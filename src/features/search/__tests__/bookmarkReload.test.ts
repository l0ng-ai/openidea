import { redo, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerEditorContribution } from "@/editor/api";
import { createMemoryBackend, type MemoryBackend } from "@/editor/core/backend";
import { attachDocument } from "@/editor/core/model/attachment";
import { DocumentManager, type DocModel } from "@/editor/core/model/document";
import { EditorSlot, releaseKeptViews, type SlotHost } from "@/editor/core/model/slot";
import { changedRegion } from "@/test/reload";
import { bookmarkGutter } from "../bookmarks/gutter";
import {
  describeBookmark,
  followFileMoves,
  isSameMark,
  loadBookmarks,
  removeBookmarks,
  toggleBookmark,
  updateBookmarkData,
  updateBookmarks,
  useBookmarks,
  type Bookmark,
} from "../bookmarks/store";

const path = "/project/file.txt";
const host: SlotHost = {
  onFocus: () => {},
  onBlur: () => {},
  onSelection: () => {},
  onUserEdit: () => {},
  onContextMenu: () => {},
};
const bookmark = (line: number, text: string, extra: Partial<Bookmark> = {}): Bookmark => ({
  path,
  line,
  text,
  created: line + 1,
  list: "default",
  ...extra,
});
/** Without what reloads remember, which `lost` and the lines cover. */
const items = () => useBookmarks.getState().items.map(({ was: _, adrift: __, ...b }) => b);
const settle = () => new Promise((r) => setTimeout(r, 0));

let backend: MemoryBackend;
let manager: DocumentManager;
let model: DocModel;
let unregister: () => void;
const slots: EditorSlot[] = [];

beforeEach(() => {
  localStorage.clear();
  loadBookmarks("/project");
  unregister = registerEditorContribution({
    id: "test.bookmarks",
    extensions: (ctx) => bookmarkGutter(ctx.path, () => {}),
  });
});
afterEach(() => {
  slots.splice(0).forEach((slot) => slot.dispose());
  manager.stop();
  unregister();
});

async function open(text: string, marks: Bookmark[]) {
  updateBookmarkData((d) => ({ ...d, items: marks }));
  backend = createMemoryBackend({ [path]: text });
  manager = new DocumentManager(backend, { settings: () => ({}), notify: vi.fn() }, (fn) => fn());
  manager.start();
  model = await manager.acquire(path);
  return show("t1");
}

function show(tab: string) {
  const slot = new EditorSlot(model, tab, host);
  slots.push(slot);
  slot.mount(document.body);
  return slot;
}

/** The Bookmarks preview: an editable view of the file that is not a tab. */
async function preview() {
  const attachment = await attachDocument(manager, path, { sharedHistory: true });
  const view = new EditorView({
    doc: attachment.text(),
    parent: document.body,
    extensions: [bookmarkGutter(path, () => {}), attachment.extension],
  });
  return { attachment, view };
}

/** Another program wrote the file: the backend reloads the open document. */
async function reload(text: string, changes = changedRegion(model.sync.localText.toString(), text)) {
  backend.patch(model.doc, changes);
  await settle();
  expect(model.sync.localText.toString()).toBe(text);
}

const gutter = (slot: EditorSlot) =>
  [...slot.view!.dom.querySelectorAll(".cm-openidea-bookmarkMnemonic")].map((el) => el.textContent);
const lost = (b: Bookmark): Bookmark => ({ ...b, lost: true });
const saved = () =>
  (JSON.parse(localStorage.getItem("openidea.bookmarks.v1:/project")!) as Bookmark[]).map(({ was: _, ...b }) => b);

const FULL = "one\ntwo\nthree\nfour\nfive\n";
const SHORT = "one\ntwo\n";
const one = bookmark(0, "one", { mnemonic: "1" });
const four = bookmark(3, "four", { mnemonic: "4", description: "Review this" });
const type = async (slot: EditorSlot, from: number, to: number, insert = "", userEvent = "input") => {
  slot.view!.dispatch({ changes: { from, to, insert }, userEvent });
  await settle();
};

describe("bookmarks of an open file that is reloaded from disk", () => {
  it("stay when a feature loaded later adds its extensions to the open editor", async () => {
    await open("zero\none\ntwo", [bookmark(2, "two")]);
    registerEditorContribution({ id: "test.later", extensions: () => [] })();
    expect(items()).toEqual([bookmark(2, "two")]);
    await reload("zero");
    expect(items()).toEqual([bookmark(2, "two", { lost: true })]);
  });

  it("keep what a tab without a view followed when a bookmark of another file changes", async () => {
    const slot = await open(FULL, [one, four]);
    slot.unmount();
    releaseKeptViews();
    await reload(SHORT);
    slot.mount(document.body);
    updateBookmarks((list) => [...list, { ...bookmark(0, "x"), path: "/project/other.txt" }]);
    await settle();
    expect(items().filter((b) => b.path === path)).toEqual([one, { ...four, lost: true }]);
  });

  it("come back with the text, also after edits of the shorter file", async () => {
    const slot = await open(FULL, [one, four]);
    await reload(SHORT);
    expect(items()).toEqual([one, lost(four)]);
    expect(gutter(slot)).toEqual(["1"]);
    await type(slot, 0, 0, "zero\n");
    expect(items()).toEqual([{ ...one, line: 1 }, lost(four)]);
    await reload(FULL);
    expect(items()).toEqual([one, four]);
    expect(gutter(slot)).toEqual(["1", "4"]);
  });

  it("stay lost in a text that only has a line like theirs", async () => {
    await open(FULL, [one, four]);
    await reload(SHORT);
    await reload("one\ntwo\nx\nfour\n");
    expect(items()).toEqual([one, lost(four)]);
    show("t2");
    await settle();
    expect(items()).toEqual([one, lost(four)]);
    await reload(FULL);
    expect(items()).toEqual([one, four]);
  });

  it("each go back to their own line when lines have the same text", async () => {
    const text = "first {\n}\nsecond {\n}\nthird {\n}\n";
    const a = bookmark(3, "}", { mnemonic: "2" });
    const b = bookmark(5, "}", { mnemonic: "4" });
    const slot = await open(text, [a, b]);
    await reload("first {\n}\n");
    await type(slot, 8, 8, "  hi();\n");
    await reload("first {\n}\nthird {\n}\n");
    await reload(text);
    expect(items()).toEqual([a, b]);
  });

  it.each([
    ["replaced", FULL, "one\nA\nB\n", "one\n"],
    ["deleted", "one\nconst a = 1;\nconst b = 2;\n", "one\nconst b = 2;\n", "one\n"],
  ])("stay lost in a text where a reload had put them on another line: %s", async (_, text, wrong, without) => {
    const line = text === FULL ? 3 : 1;
    const mark = bookmark(line, text.split("\n")[line]!, { mnemonic: "4" });
    await open(text, [mark]);
    await reload(wrong);
    await reload(without);
    await reload(wrong);
    expect(items().map((b) => !!b.lost)).toEqual([true]);
    await reload(text);
    expect(items()).toEqual([mark]);
  });

  it("come back to a text where a reload had rewritten their line and the next", async () => {
    await open(FULL, [four]);
    const edited = "one\ntwo\nthree\nFOUR\nFIVE\n";
    await reload(edited);
    await reload(SHORT);
    await reload(edited);
    expect(items()).toEqual([{ ...four, text: "FOUR" }]);
  });

  it("come back after several other versions", async () => {
    await open(FULL, [one, four]);
    await reload("one\nA\nB\n");
    await reload("Z\n");
    await reload("one\ntwo\nthree\nFOUR\n");
    await reload(FULL);
    expect(items()).toEqual([one, four]);
  });

  it("stay where edits keep them: a line that is split and joined, indented or moved down", async () => {
    const slot = await open("a\nfoo(1, 2)\nb\n", [bookmark(1, "foo(1, 2)")]);
    await reload("a\nfoo(\n  1, 2)\nb\n");
    expect(items()).toEqual([bookmark(1, "foo(1, 2)")]);
    await type(slot, 0, 0, "x");
    await reload("xa\nfoo(1, 2)\nb\n");
    await reload("xa\nnew\n  foo(1, 2)\nb\n");
    expect(items()).toEqual([{ ...bookmark(1, "foo(1, 2)"), line: 2 }]);
  });

  it.each([
    ["kept", () => {}],
    ["released", () => void releaseKeptViews()],
  ])("follow reloads in a hidden tab whose view is %s", async (_, hide) => {
    const slot = await open(FULL, [one, four]);
    slot.unmount();
    hide();
    await reload(SHORT);
    slot.mount(document.body);
    await settle();
    expect(items()).toEqual([one, lost(four)]);
    slot.unmount();
    hide();
    await reload(FULL);
    slot.mount(document.body);
    await settle();
    expect(items()).toEqual([one, four]);
    expect(gutter(slot)).toEqual(["1", "4"]);
  });

  it("come back in every split, and after the project was reopened", async () => {
    const left = await open(FULL, [one, four]);
    const right = show("t2");
    await reload(SHORT);
    loadBookmarks("/other");
    loadBookmarks("/project");
    expect(items()).toEqual([one, lost(four)]);
    await reload(FULL);
    expect(items()).toEqual([one, four]);
    expect(saved()).toEqual([one, four]);
    expect(gutter(left)).toEqual(["1", "4"]);
    expect(gutter(right)).toEqual(["1", "4"]);
  });

  it("come back when the file is opened after it was restored", async () => {
    const slot = await open(FULL, [one, four]);
    await reload(SHORT);
    slot.dispose();
    slots.splice(0);
    const stored = useBookmarks.getState().items;
    manager.stop();
    const again = await open(FULL, stored);
    await settle();
    expect(items()).toEqual([one, four]);
    expect(saved()).toEqual([one, four]);
    expect(gutter(again)).toEqual(["1", "4"]);
  });

  it("follow Undo and Redo of the reload, also in a split", async () => {
    const left = await open(FULL, [one, four]);
    const right = show("t2");
    await reload(SHORT);
    for (const [step, want] of [
      [undo, [one, four]],
      [redo, [one, lost(four)]],
      [undo, [one, four]],
    ] as const) {
      expect(step(left.view!)).toBe(true);
      // oxlint-disable-next-line no-await-in-loop -- the steps follow each other
      await settle();
      expect(items()).toEqual(want);
    }
    expect(gutter(right)).toEqual(["1", "4"]);
  });

  it("come back when the user puts the text back", async () => {
    const slot = await open(FULL, [one, four]);
    await reload(SHORT);
    await type(slot, SHORT.length, SHORT.length, FULL.slice(SHORT.length), "input.rollback");
    expect(items()).toEqual([one, four]);
  });

  it("are deleted with a line the user deletes, also by Redo right after a reload", async () => {
    const slot = await open("hello\nremove\nend\n", []);
    await reload("hello!\nremove\nend\n");
    await type(slot, 6, 13, "", "delete");
    undo(slot.view!);
    updateBookmarks(() => [bookmark(0, "hello"), bookmark(1, "remove")]);
    redo(slot.view!);
    await settle();
    expect(items()).toEqual([bookmark(0, "hello")]);
  });

  it("are deleted with a line the user deletes in the preview, also by Redo right after a reload", async () => {
    const slot = await open("hello\nremove\nend\n", []);
    const { attachment, view } = await preview();
    slot.dispose();
    slots.splice(0);
    await reload("hello!\nremove\nend\n");
    view.dispatch({ changes: { from: 6, to: 13 }, userEvent: "delete" });
    attachment.undo();
    updateBookmarks(() => [bookmark(0, "hello"), bookmark(1, "remove")]);
    attachment.redo();
    await settle();
    expect(items()).toEqual([bookmark(0, "hello")]);
    view.destroy();
    attachment.release();
  });

  it("stay at their path when a rename onto it is undone after a reload", async () => {
    const other = "/project/else.txt";
    const mine = bookmark(0, "one", { mnemonic: "1" });
    const theirs = bookmark(0, "one", { mnemonic: "2", path: other });
    updateBookmarkData((d) => ({ ...d, items: [theirs, mine] }));
    followFileMoves([{ from: other, to: path }]);
    await open("one\n", [...useBookmarks.getState().items]);
    await reload("one\ntwo\n");
    followFileMoves([{ from: path, to: other }]);
    expect(items()).toEqual(expect.arrayContaining([mine, theirs]));
  });

  it("are deleted and described one at a time when one comes back to a line with another", async () => {
    await open("one\ntwo\n", [bookmark(1, "two")]);
    await reload("one\n");
    await reload("one\nother\n");
    updateBookmarks((list) => toggleBookmark(list, path, 1, "other", 9));
    await reload("one\ntwo\n");
    const [first, second] = useBookmarks.getState().items;
    expect([first!.line, second!.line]).toEqual([1, 1]);
    updateBookmarks((list) => describeBookmark(list, first!, "Mine"));
    expect(items().map((b) => b.description)).toEqual(["Mine", undefined]);
    updateBookmarks((list) => removeBookmarks(list, (b) => isSameMark(b, second!)));
    expect(items().map((b) => b.description)).toEqual(["Mine"]);
  });

  it("both come back when a rename left two on one line", async () => {
    const both = [bookmark(3, "four", { mnemonic: "1" }), bookmark(3, "four", { mnemonic: "2", created: 9 })];
    await open(FULL, both);
    await reload(SHORT);
    await reload(FULL);
    expect(items()).toEqual(both);
  });

  it("are told apart from a new bookmark on the line they were on", async () => {
    await open("one\ntwo\nthree\n", [bookmark(1, "two", { mnemonic: "2" })]);
    await reload("one\n");
    await reload("one\nother\n");
    updateBookmarks((list) => toggleBookmark(list, path, 1, "other", 9));
    const two = useBookmarks.getState().items.find((b) => b.lost)!;
    updateBookmarks((list) => describeBookmark(list, two, "Mine"));
    expect(items().map((b) => [b.text, !!b.lost, b.description])).toEqual([
      ["two", true, "Mine"],
      ["other", false, undefined],
    ]);
    updateBookmarks((list) => toggleBookmark(list, path, 1, "other"));
    expect(items().map((b) => b.text)).toEqual(["two"]);
  });
});
