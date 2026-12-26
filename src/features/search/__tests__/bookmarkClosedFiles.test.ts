import { redo, undo } from "@codemirror/commands";
import { Text } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerEditorContribution } from "@/editor/api";
import { createMemoryBackend, type MemoryBackend } from "@/editor/core/backend";
import { DocumentManager } from "@/editor/core/model/document";
import { contentKey } from "@/editor/core/cm/lineMarks";
import { EditorSlot, releaseKeptViews, type SlotHost } from "@/editor/core/model/slot";
import { notifyFilesMoved } from "@/platform/fileOps";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { RELOADS } from "@/test/closedFiles";
import { lineRegions } from "@/test/reload";
import { bookmarkGutter, followClosedBookmarks } from "../bookmarks/gutter";
import {
  followFileMoves,
  loadBookmarks,
  removeBookmarks,
  updateBookmarkData,
  updateBookmarks,
  useBookmarks,
  type Bookmark,
} from "../bookmarks/store";

const disk = await vi.hoisted(async () => (await import("@/test/closedFiles")).fakeDisk());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    ...disk.ipc,
    commands: {
      ...real.commands,
      fsDiffTexts: disk.read,
      fsStamps: disk.stamps,
      fsEntryKind: async (path: string) =>
        disk.files.has(path) ? { status: "ok", data: "file" } : { status: "error", error: { kind: "notFound" } },
    },
  };
});

const path = "/project/orders.ts";
const host: SlotHost = {
  onFocus: () => {},
  onBlur: () => {},
  onSelection: () => {},
  onUserEdit: () => {},
  onContextMenu: () => {},
};
const settle = () => new Promise((r) => setTimeout(r, 0));
const bookmark = (line: number, text: string, extra: Partial<Bookmark> = {}): Bookmark => ({
  path,
  line,
  text,
  created: line + 1,
  list: "default",
  ...extra,
});
const items = () => useBookmarks.getState().items.map(({ was: _, adrift: __, ...b }) => b);
const lost = (b: Bookmark): Bookmark => ({ ...b, lost: true });
const lines = (...all: string[]) => all.map((line) => `${line}\n`).join("");

const FULL = lines("one", "two", "three", "four", "five");
const two = bookmark(1, "two", { mnemonic: "2" });
const four = bookmark(3, "four", { description: "Review this" });

let stop: () => void;
let unregister: () => void;
let manager: DocumentManager | null = null;
let backend: MemoryBackend;
const slots: EditorSlot[] = [];

/** Opens the project, as when the app starts. */
async function start() {
  useProject.setState({ project: { root: "/project" } as never });
  loadBookmarks("/project");
  stop = followClosedBookmarks();
  await settle();
}
async function quit() {
  useProject.setState({ project: null });
  loadBookmarks(null);
  await settle();
  stop();
}

async function closed(text: string, marks: Bookmark[]) {
  disk.files.set(path, text);
  updateBookmarkData((d) => ({ ...d, items: marks }));
  await settle();
}

async function openTab() {
  backend = createMemoryBackend(Object.fromEntries(disk.files));
  manager = new DocumentManager(backend, { settings: () => ({}), notify: vi.fn() }, (fn) => fn());
  manager.start();
  const model = await manager.acquire(path);
  const slot = new EditorSlot(model, "t1", host);
  slots.push(slot);
  slot.mount(document.body);
  await settle();
  return { model, slot };
}

beforeEach(async () => {
  localStorage.clear();
  disk.files.clear();
  unregister = registerEditorContribution({
    id: "test.bookmarks",
    extensions: (ctx) => bookmarkGutter(ctx.path, () => {}),
  });
  await start();
  disk.read.mockClear();
});
afterEach(() => {
  slots.splice(0).forEach((slot) => slot.dispose());
  manager?.releaseProjectDocuments();
  manager?.stop();
  manager = null;
  unregister();
  stop();
  loadBookmarks(null);
  useProject.setState({ project: null });
});

describe("bookmarks of a file that is not open", () => {
  it("follow their lines when lines are added and removed above them", async () => {
    await closed(FULL, [two, four]);
    await disk.change({ [path]: lines("zero", "one", "two", "three", "four", "five") });
    expect(items()).toEqual([
      { ...two, line: 2 },
      { ...four, line: 4 },
    ]);
    await disk.change({ [path]: lines("two", "three", "four", "five") });
    expect(items()).toEqual([
      { ...two, line: 0 },
      { ...four, line: 2 },
    ]);
  });

  it("wait for their line when it is gone, and keep its text", async () => {
    await closed(FULL, [two, four]);
    await disk.change({ [path]: lines("one", "two", "five") });
    expect(items()).toEqual([two, lost(four)]);
    await disk.change({ [path]: FULL });
    expect(items()).toEqual([two, four]);
  });

  it("are on their lines after the file was deleted and is back, also with another text", async () => {
    await closed(FULL, [two, four]);
    await disk.change({ [path]: null });
    expect(items()).toEqual([two, four]);
    await disk.change({ [path]: FULL });
    expect(items()).toEqual([two, four]);
    await disk.change({ [path]: null });
    await disk.change({ [path]: `zero\n${FULL}` });
    expect(items()).toEqual([
      { ...two, line: 2 },
      { ...four, line: 4 },
    ]);
  });

  it("stay with their own line among lines that read the same", async () => {
    const block = (name: string) => [`${name} {`, "  save();", "}"];
    await closed(lines(...block("a"), ...block("b"), ...block("c")), [bookmark(4, "save();")]);
    await disk.change({ [path]: lines(...block("a"), ...block("new"), ...block("b"), ...block("c")) });
    expect(items()).toEqual([bookmark(4, "save();", { line: 7 })]);
    await disk.change({ [path]: lines(...block("a"), ...block("c")) });
    expect(items()).toEqual([bookmark(4, "save();", { line: 7, lost: true })]);
  });

  it("stay with their own line next to blank lines that moved", async () => {
    await closed("run()\n\nend()", [bookmark(0, "run()")]);
    await disk.change({ [path]: "init()\n\nrun()\nfinish()\nend()" });
    expect(items()).toEqual([bookmark(0, "run()", { line: 2 })]);
  });

  it("that lost their line before are back when the file has its earlier text already", async () => {
    const was = [{ doc: contentKey(Text.of(FULL.split("\n"))), line: 3 }];
    await closed(FULL, [{ ...four, line: 1, lost: true, was }]);
    expect(items()).toEqual([four]);
  });

  it("are looked up again on focus when their file was missing", async () => {
    await closed(FULL, [four]);
    await disk.change({ [path]: null });
    disk.files.set(path, `zero\n${FULL}`);
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(items()).toEqual([{ ...four, line: 4 }]);
  });

  it("ignore line endings", async () => {
    await closed(FULL, [four]);
    await disk.change({ [path]: `zero\n${FULL}`.replace(/\n/g, "\r\n") });
    expect(items()).toEqual([{ ...four, line: 4 }]);
  });

  it("move once when the file is opened before its change was read", async () => {
    await closed(FULL, [two, four]);
    const changed = disk.change({ [path]: `zero\n${FULL}` });
    const { slot } = await openTab();
    await changed;
    await settle();
    expect(items()).toEqual([
      { ...two, line: 2 },
      { ...four, line: 4 },
    ]);
    expect(slot.view!.dom.querySelector(".cm-openidea-bookmarkMnemonic")!.textContent).toBe("2");
  });

  it("keep to their line numbers when the file is edited before its change was read", async () => {
    await closed(FULL, [four]);
    const known = disk.read.getMockImplementation()!;
    let answer = () => {};
    disk.read.mockImplementation(async (files) => {
      const data = await known(files);
      await new Promise<void>((resolve) => (answer = resolve));
      return data;
    });
    disk.files.set(path, `zero\n${FULL}`);
    const { slot } = await openTab();
    updateBookmarks((list) => [...list, bookmark(0, "zero")]);
    slot.view!.dispatch({ changes: { from: 0, insert: "x\ny\n" }, userEvent: "input" });
    answer();
    await settle();
    disk.read.mockImplementation(known);
    expect(items().map((b) => b.line)).toEqual([2, 5]);
  });

  it("don't move one that was set before the change of the opened file was read", async () => {
    await closed(FULL, [four]);
    disk.files.set(path, `zero\n${FULL}`);
    const known = disk.read.getMockImplementation()!;
    let answer = () => {};
    disk.read.mockImplementationOnce(async (files) => {
      const data = await known(files);
      await new Promise<void>((resolve) => (answer = resolve));
      return data;
    });
    await openTab();
    updateBookmarks((list) => [...list, bookmark(2, "two")]);
    answer();
    await settle();
    expect(items().map((b) => b.line)).toEqual([2, 4]);
  });

  it("go on from the text its editor had when the tab is closed", async () => {
    await closed(FULL, [four]);
    const { model, slot } = await openTab();
    slot.view!.dispatch({ changes: { from: 0, insert: "zero\n" }, userEvent: "input" });
    await model.save("explicit");
    slot.dispose();
    await settle();
    await disk.change({ [path]: `zero\n${FULL}` });
    expect(items()).toEqual([{ ...four, line: 4 }]);
    await disk.change({ [path]: `a\nb\nzero\n${FULL}` });
    expect(items()).toEqual([{ ...four, line: 6 }]);
  });

  it("save the text they moved in with their lines", async () => {
    await closed(FULL, [four]);
    await disk.change({ [path]: `zero\n${FULL}` });
    expect(localStorage.getItem("openidea.markedFiles.v1:/project")).toContain(
      contentKey(Text.of(`zero\n${FULL}`.split("\n"))),
    );
  });

  it("follow their lines in a renamed file", async () => {
    await closed(FULL, [four]);
    const to = "/project/renamed.ts";
    disk.files.delete(path);
    disk.files.set(to, `import\n${FULL}`);
    await notifyFilesMoved([{ from: path, to }]);
    followFileMoves([{ from: path, to }]);
    await disk.change({ [to]: `import\n${FULL}` });
    expect(items()).toEqual([{ ...four, path: to, line: 4 }]);
  });

  const focus = async () => {
    window.dispatchEvent(new Event("focus"));
    await settle();
  };

  it.each([
    ["binary", "\0\0"],
    ["too large to compare", `${FULL}${"x".repeat(5 * 1024 * 1024)}`],
  ])("stay on their line numbers while the file is %s, and its earlier text is not sent again", async (_, other) => {
    await closed(FULL, [two, four]);
    await disk.change({ [path]: other });
    expect(items()).toEqual([two, four]);
    disk.read.mockClear();
    await focus();
    await focus();
    await disk.change({ [path]: `${other}y` });
    expect(disk.read.mock.calls.flatMap(([files]) => files.map((f) => f.text)).join("")).toBe("");
    disk.read.mockClear();
    await focus();
    await focus();
    expect(disk.read.mock.calls.length).toBeLessThanOrEqual(1);
    expect(items()).toEqual([two, four]);
    await disk.change({ [path]: FULL });
    await disk.change({ [path]: `zero\n${FULL}` });
    expect(items().map((b) => b.line)).toEqual([2, 4]);
  });

  it("wait in their text while the file can't be read, which is sent again only when the file changed", async () => {
    await closed(FULL, [four]);
    disk.locked.add(path);
    await disk.change({ [path]: `zero\n${FULL}` });
    await focus();
    disk.read.mockClear();
    await focus();
    await focus();
    expect(disk.read).not.toHaveBeenCalled();
    disk.locked.clear();
    disk.files.set(path, `new\nzero\n${FULL}`);
    await focus();
    expect(items()).toEqual([{ ...four, line: 5 }]);
  });

  it("outside the project are looked up on focus, and read when they changed", async () => {
    const outside = "/other/lib.ts";
    disk.files.set(outside, FULL);
    updateBookmarks(() => [{ ...four, path: outside }]);
    await settle();
    await focus();
    disk.read.mockClear();
    await focus();
    expect(disk.read).not.toHaveBeenCalled();
    disk.files.set(outside, `zero\n${FULL}`);
    await focus();
    expect(items()).toEqual([{ ...four, path: outside, line: 4 }]);
  });

  it("don't send the text of a file that is too large to compare", async () => {
    const big = `${FULL}${"x".repeat(5 * 1024 * 1024)}`;
    await closed(FULL, [four]);
    const { model, slot } = await openTab();
    backend.patch(model.doc, lineRegions(FULL, big));
    slot.dispose();
    await settle();
    disk.read.mockClear();
    await disk.change({ [path]: big });
    expect(disk.read.mock.calls).toEqual([[[{ path, text: "" }]]]);
    expect(items()).toEqual([four]);
  });

  it("don't read files without bookmarks, nor others than the changed ones", async () => {
    await closed(FULL, [four, { ...two, path: "/project/other.ts" }]);
    disk.read.mockClear();
    await disk.change(Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`/project/src/f${i}.ts`, "x"])));
    expect(disk.read).not.toHaveBeenCalled();
    await disk.change({ [path]: `zero\n${FULL}`, "/project/src/f1.ts": "y" });
    expect(disk.read.mock.calls).toEqual([[[{ path, text: FULL }]]]);
    updateBookmarks((list) => removeBookmarks(list, (b) => b.path === path));
    await settle();
    await disk.change({ [path]: FULL });
    expect(disk.read).toHaveBeenCalledOnce();
  });
});

describe("bookmarks are where they are in an open file", () => {
  it.each(RELOADS)("%s", async (_, before, after) => {
    const all = () => before.split("\n").map((text, line) => bookmark(line, text.trim()));
    await closed(before, all());
    await disk.change({ [path]: after });
    const got = items();

    disk.files.set(path, before);
    updateBookmarks(() => []);
    await settle();
    const { model } = await openTab();
    updateBookmarks(() => all());
    await settle();
    backend.patch(model.doc, lineRegions(before, after));
    await settle();
    expect(got).toEqual(items());
  });
});

describe("bookmarks of a file that changed while the project was closed", () => {
  /** The project was closed with `FULL` and is opened with `changed`. */
  const changed = `x\ny\nz\n${FULL}`;
  async function reopened() {
    await closed(FULL, [four]);
    await quit();
    disk.files.set(path, changed);
    await start();
    expect(items()).toEqual([four]);
  }

  it("are back at that place after their line was gone, and found from the earlier text", async () => {
    await reopened();
    await disk.change({ [path]: lines("two", "three", "four", "five") });
    expect(items()).toEqual([lost(four)]);
    await disk.change({ [path]: changed });
    expect(items()).toEqual([four]);
    await disk.change({ [path]: FULL });
    expect(items()).toEqual([four]);
    await disk.change({ [path]: changed });
    expect(items()).toEqual([{ ...four, line: 6 }]);
  });

  it("are back at that place also when their line went away later, or the project was reopened", async () => {
    await reopened();
    await disk.change({ [path]: `w\n${changed}` });
    await quit();
    await start();
    await disk.change({ [path]: lines("two", "three", "four", "five") });
    await disk.change({ [path]: changed });
    expect(items()).toEqual([four]);
  });

  it("are back at that place also after their line there was rewritten", async () => {
    await reopened();
    const rewritten = changed.replace("z\none\ntwo\n", "a\nb\nc\n");
    await disk.change({ [path]: rewritten });
    const there = items();
    expect(there).toMatchObject([{ line: 4 }]);
    await disk.change({ [path]: lines("x", "y", "five") });
    await disk.change({ [path]: rewritten });
    expect(items()).toEqual(there);
  });

  it("remember their line after many other changes", async () => {
    await reopened();
    // oxlint-disable-next-line no-await-in-loop -- one after another
    for (let i = 0; i < 12; i++) await disk.change({ [path]: `${changed}${i}\n` });
    await disk.change({ [path]: FULL });
    await disk.change({ [path]: `zero\n${FULL}` });
    expect(items()).toEqual([{ ...four, line: 4 }]);
  });

  it("stay on their line numbers and are back on their lines with the earlier text", async () => {
    await closed(FULL, [two, four]);
    await quit();
    disk.files.set(path, `x\ny\nz\n${FULL}`);
    await start();
    expect(items()).toEqual([two, four]);
    await disk.change({ [path]: FULL });
    expect(items()).toEqual([two, four]);
  });

  it("know the text they were moved in right before the window closed", async () => {
    await closed(FULL, [four]);
    await new Promise((r) => setTimeout(r, 600));
    await disk.change({ [path]: `zero\n${FULL}` });
    window.dispatchEvent(new Event("pagehide"));
    const saved = { ...localStorage };
    await quit();
    localStorage.clear();
    Object.assign(localStorage, saved);
    await start();
    await disk.change({ [path]: "other\n" });
    await disk.change({ [path]: `zero\n${FULL}` });
    expect(items()).toEqual([{ ...four, line: 4 }]);
  });

  it("saved by an earlier version stay on their line numbers until one is set in the file", async () => {
    await closed(FULL, [four]);
    await quit();
    localStorage.removeItem("openidea.markedFiles.v1:/project");
    await start();
    disk.read.mockClear();
    await disk.change({ [path]: `zero\n${FULL}` });
    expect(disk.read).not.toHaveBeenCalled();
    expect(items()).toEqual([four]);
  });

  it("only follow changes on the host they were set on", async () => {
    const session = (host: string) => ({
      target: { kind: "ssh", config: host },
      root: "/project",
      host,
      os: "linux",
      commands: [],
    });
    const connect = async (host: string) => {
      useRemote.setState({ session: session(host) as never });
      useProject.setState({ project: { root: "/project" } as never });
      await settle();
    };
    await connect("a");
    await closed(FULL, [four]);
    disk.files.set(path, "one\ntwo\n");
    await connect("b");
    disk.files.set(path, FULL.replace("two", "2"));
    await connect("a");
    expect(items()).toEqual([four]);
    await disk.change({ [path]: FULL });
    disk.files.set(path, lines("p", "q", "r", "s"));
    await connect("b");
    disk.read.mockClear();
    await disk.change({ [path]: lines("new", "p", "q", "r", "s") });
    expect(disk.read).not.toHaveBeenCalled();
    disk.files.set(path, FULL.replace("five", "5"));
    await connect("a");
    expect(items()).toEqual([four]);
    await disk.change({ [path]: `zero\n${FULL}` });
    expect(items()).toEqual([{ ...four, line: 4 }]);
    useRemote.setState({ session: null });
  });

  it("set on another host don't follow changes here after their file is renamed or opened here", async () => {
    await closed(FULL, [four]);
    await quit();
    const key = "openidea.markedFiles.v1:/project";
    localStorage.setItem(key, localStorage.getItem(key)!.replaceAll('"at":"/project"', '"at":"elsewhere"'));
    await start();
    const { slot } = await openTab();
    slot.dispose();
    await settle();
    const to = "/project/renamed.ts";
    disk.files.set(to, FULL);
    await notifyFilesMoved([{ from: path, to }]);
    followFileMoves([{ from: path, to }]);
    await settle();
    disk.read.mockClear();
    await disk.change({ [to]: `zero\n${FULL}` });
    expect(disk.read).not.toHaveBeenCalled();
    expect(items()).toEqual([{ ...four, path: to }]);

    updateBookmarks((list) => [...list, bookmark(0, "x", { path: "/project/other.ts" })]);
    await disk.change({ "/project/other.ts": "new\nx\n" });
    expect(disk.read).toHaveBeenCalled();
  });

  it("know the text of a file that is too large to compare", async () => {
    const big = `${FULL}${"x".repeat(5 * 1024 * 1024)}`;
    await closed(big, []);
    const { slot } = await openTab();
    updateBookmarks(() => [four]);
    await settle();
    slot.dispose();
    await settle();
    await quit();
    disk.files.set(path, `zero\n${FULL}`);
    await start();
    await disk.change({ [path]: lines("one", "two") });
    await disk.change({ [path]: big });
    const again = await openTab();
    expect(items()).toEqual([four]);
    again.slot.dispose();
  });

  it("follow their lines from the unchanged text on", async () => {
    await closed(FULL, [four]);
    await quit();
    await start();
    await disk.change({ [path]: `zero\n${FULL}` });
    expect(items()).toEqual([{ ...four, line: 4 }]);
  });

  it("are back on their lines when a tab shows the file", async () => {
    await closed(FULL, [four]);
    await quit();
    disk.files.set(path, `x\ny\nz\n${FULL}`);
    await start();
    const { model } = await openTab();
    backend.patch(model.doc, lineRegions(model.sync.localText.toString(), FULL));
    await settle();
    expect(items()).toEqual([four]);
  });
});

describe("bookmarks of a hidden tab without a view", () => {
  it("follow a reload in the list at once, and stay there when the tab is shown", async () => {
    await closed(FULL, [two, four]);
    const { model, slot } = await openTab();
    slot.unmount();
    releaseKeptViews();
    backend.patch(model.doc, lineRegions(FULL, `zero\n${lines("one", "two", "five")}`));
    await settle();
    expect(items()).toEqual([{ ...two, line: 2 }, lost(four)]);
    slot.mount(document.body);
    await settle();
    expect(items()).toEqual([{ ...two, line: 2 }, lost(four)]);
    backend.patch(model.doc, lineRegions(model.sync.localText.toString(), FULL));
    await settle();
    expect(items()).toEqual([two, four]);
  });

  it("are only lost when a reload is undone and redone", async () => {
    await closed(FULL, [four]);
    const { model, slot } = await openTab();
    slot.unmount();
    releaseKeptViews();
    const run = (command: typeof undo) =>
      command({ state: slot.currentState(), dispatch: (tr) => slot.dispatchLocal(tr) });
    backend.patch(model.doc, lineRegions(FULL, lines("one", "two")));
    await settle();
    expect(items()).toEqual([lost(four)]);
    run(undo);
    expect(items()).toEqual([four]);
    run(redo);
    expect(items()).toEqual([lost(four)]);
    run(undo);
    expect(items()).toEqual([four]);
  });

  it("don't bring back one that was removed meanwhile", async () => {
    await closed(FULL, [two, four]);
    const { model, slot } = await openTab();
    slot.unmount();
    releaseKeptViews();
    updateBookmarks((list) => removeBookmarks(list, (b) => b.line === 1));
    backend.patch(model.doc, [{ from: 0, to: 0, insert: "zero\n" }]);
    await settle();
    slot.mount(document.body);
    await settle();
    expect(items()).toEqual([{ ...four, line: 4 }]);
  });

  it("follow unsaved edits, not the file on disk", async () => {
    await closed(FULL, [four]);
    const { slot } = await openTab();
    slot.unmount();
    releaseKeptViews();
    slot.dispatchLocal({ changes: { from: 0, insert: "zero\n" } });
    expect(items()).toEqual([{ ...four, line: 4 }]);
    await disk.change({ [path]: `a\nb\nc\n${FULL}` });
    expect(items()).toEqual([{ ...four, line: 4 }]);
  });
});
