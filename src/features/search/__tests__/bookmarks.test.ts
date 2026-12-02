import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { _setActiveEditor, _setFocusedCellEditor, type TextEditorHandle } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { provideEditorService } from "@/workbench/contributions";
import { activate, caretLine } from "../index";
import {
  assignMnemonic,
  bookmarkByMnemonic,
  bookmarkLabel,
  describeBookmark,
  linesOf,
  loadBookmarks,
  marksOf,
  toggleMnemonic,
  renameBookmarks,
  toggleBookmark,
  updateBookmarks,
  useBookmarkPopups,
  useBookmarks,
  type Bookmark,
} from "../bookmarks/store";

describe("bookmark helpers", () => {
  it("toggles on and off, keeping the list sorted", () => {
    let list: Bookmark[] = [];
    list = toggleBookmark(list, "/p/b.kt", 3, "  val x = 1  ", 1);
    list = toggleBookmark(list, "/p/a.kt", 9, "fun a()", 2);
    list = toggleBookmark(list, "/p/b.kt", 1, "import", 3);
    expect(list.map((b) => `${b.path}:${b.line}`)).toEqual(["/p/a.kt:9", "/p/b.kt:1", "/p/b.kt:3"]);
    expect(list[2]!.text).toBe("val x = 1");
    list = toggleBookmark(list, "/p/b.kt", 1, "import");
    expect(linesOf(list, "/p/b.kt")).toEqual([3]);
  });

  it("follows renames and drops deleted files", () => {
    const list = [
      { path: "/p/dir/a", line: 1, text: "", created: 1 },
      { path: "/p/other", line: 2, text: "", created: 1 },
    ];
    expect(renameBookmarks(list, "/p/dir", "/p/new").map((b) => b.path)).toEqual(["/p/new/a", "/p/other"]);
    expect(renameBookmarks(list, "/p/dir", null).map((b) => b.path)).toEqual(["/p/other"]);
  });
});

describe("bookmark store", () => {
  beforeEach(() => localStorage.clear());

  it("persists per project", () => {
    loadBookmarks("/p1");
    updateBookmarks((l) => toggleBookmark(l, "/p1/a", 0, "x"));
    loadBookmarks("/p2");
    expect(useBookmarks.getState().items).toEqual([]);
    loadBookmarks("/p1");
    expect(linesOf(useBookmarks.getState().items, "/p1/a")).toEqual([0]);
  });

  it("ignores corrupt storage", () => {
    localStorage.setItem(
      "openidea.bookmarks.v1:/bad",
      JSON.stringify([{ path: 1 }, { path: "/bad/x", line: 2 }, "nope"]),
    );
    loadBookmarks("/bad");
    expect(useBookmarks.getState().items.map((b) => b.line)).toEqual([2]);
  });
});

describe("mnemonic bookmarks", () => {
  it("assigns a mnemonic, moving it from another bookmark", () => {
    let list: Bookmark[] = [];
    list = assignMnemonic(list, "/p/a", 1, "one", "A", undefined, 1);
    list = assignMnemonic(list, "/p/b", 2, "two", "A", "second", 2);
    expect(bookmarkByMnemonic(list, "A")).toMatchObject({ path: "/p/b", line: 2, description: "second" });
    expect(list.find((b) => b.path === "/p/a")?.mnemonic).toBeUndefined();
    list = assignMnemonic(list, "/p/b", 2, "two", null, "");
    expect(list.find((b) => b.path === "/p/b")).toEqual({ path: "/p/b", line: 2, text: "two", created: 2 });
  });

  it("⌃⇧digit toggles a numbered bookmark", () => {
    let list = toggleMnemonic([], "/p/a", 3, "x", "1");
    expect(marksOf(list, "/p/a")).toEqual([{ line: 3, mnemonic: "1" }]);
    list = toggleMnemonic(list, "/p/a", 5, "y", "1");
    expect(marksOf(list, "/p/a")).toEqual([
      { line: 3, mnemonic: null },
      { line: 5, mnemonic: "1" },
    ]);
    list = toggleMnemonic(list, "/p/a", 5, "y", "1");
    expect(linesOf(list, "/p/a")).toEqual([3]);
  });

  it("keeps mnemonics and descriptions when storage reloads", () => {
    const list: Bookmark[] = [{ path: "/p/a", line: 1, text: "a", created: 1, mnemonic: "7", description: "note" }];
    localStorage.setItem(
      "openidea.bookmarks.v1:/m",
      JSON.stringify([...list, { path: "/p/b", line: 0, mnemonic: "ab" }]),
    );
    loadBookmarks("/m");
    expect(useBookmarks.getState().items.map((b) => b.mnemonic)).toEqual(["7", undefined]);
    expect(useBookmarks.getState().items[0]).toMatchObject({ line: 1, description: "note" });
  });

  it("F3 on a selection uses it as the description; Rename edits it", () => {
    let list = toggleBookmark([], "/p/a", 0, "let x = 1;", 1, "  important  ");
    expect(bookmarkLabel(list[0]!)).toBe("important");
    list = describeBookmark(list, "/p/a", 0, "renamed");
    expect(bookmarkLabel(list[0]!)).toBe("renamed");
    list = describeBookmark(list, "/p/a", 0, " ");
    expect(bookmarkLabel(list[0]!)).toBe("let x = 1;");
  });
});

describe("bookmarks in a notebook", () => {
  let dispose: (() => void) | null = null;
  let activePathValue: string | null = null;

  beforeEach(() => {
    localStorage.clear();
    loadBookmarks("/p");
    activePathValue = null;
    provideEditorService({
      openFile: async () => {},
      openInput: async () => {},
      activePath: () => activePathValue,
      activeCursor: () => null,
      saveAll: async () => {},
    });
    useContextKeys.setState({ projectOpen: true, textEditorActive: true }, true);
    dispose = activate() ?? null;
  });

  afterEach(() => {
    dispose?.();
    dispose = null;
    useBookmarkPopups.setState({ chooser: null, list: false, editing: null, naming: null });
    useContextKeys.setState({}, true);
    _setFocusedCellEditor(null);
    _setActiveEditor(null);
  });

  it("read no caret line from a focused notebook cell", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({ doc: "a\nb\n", parent: host });
    const cell = new EditorView({ doc: "x = 1\n", parent: host });
    const handle = { view, ctx: { doc: 1, path: "/p/a.ts", language: "", uiMode: null, readOnly: false } };
    _setActiveEditor(handle as TextEditorHandle);
    try {
      expect(caretLine()?.path).toBe("/p/a.ts");
      cell.focus();
      _setFocusedCellEditor(cell);
      expect(caretLine()).toBeNull();
      _setFocusedCellEditor(null);
      expect(caretLine()?.path).toBe("/p/a.ts");
    } finally {
      _setFocusedCellEditor(null);
      _setActiveEditor(null);
      cell.destroy();
      view.destroy();
      host.remove();
    }
  });

  it("toggles a file bookmark for the notebook on navigate.toggleBookmark without touching the last text tab", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({ doc: "const a = 1;\n", parent: host });
    const cell = new EditorView({ doc: "x = 1\n", parent: host });
    _setActiveEditor({
      view,
      ctx: { doc: 1, path: "/p/a.ts", language: "", uiMode: null, readOnly: false },
    } as TextEditorHandle);
    activePathValue = "/p/analysis.ipynb";
    cell.focus();
    _setFocusedCellEditor(cell);
    try {
      await executeAction("navigate.toggleBookmark");
      expect(useBookmarks.getState().paths.map((p) => p.path)).toEqual(["/p/analysis.ipynb"]);
      expect(useBookmarks.getState().items).toEqual([]);
      // Toggling again removes the notebook file bookmark.
      await executeAction("navigate.toggleBookmark");
      expect(useBookmarks.getState().paths).toEqual([]);
      // Mnemonic line-bookmark actions still decline rather than bookmarking the last text tab.
      await executeAction("navigate.toggleBookmark1");
      await executeAction("navigate.toggleBookmarkWithMnemonic");
      expect(useBookmarks.getState().items).toEqual([]);
      expect(useBookmarkPopups.getState().chooser).toBeNull();
    } finally {
      cell.destroy();
      view.destroy();
      host.remove();
    }
  });

  it("toggles a file bookmark for the notebook on bookmarks.toggleFileBookmark", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({ doc: "const a = 1;\n", parent: host });
    const cell = new EditorView({ doc: "x = 1\n", parent: host });
    _setActiveEditor({
      view,
      ctx: { doc: 1, path: "/p/a.ts", language: "", uiMode: null, readOnly: false },
    } as TextEditorHandle);
    activePathValue = "/p/analysis.ipynb";
    cell.focus();
    _setFocusedCellEditor(cell);
    try {
      await executeAction("bookmarks.toggleFileBookmark");
      expect(useBookmarks.getState().paths.map((p) => p.path)).toEqual(["/p/analysis.ipynb"]);
      // Also works on a notebook tab when no text editor is active and no cell has focus.
      _setFocusedCellEditor(null);
      _setActiveEditor(null);
      await executeAction("bookmarks.toggleFileBookmark");
      expect(useBookmarks.getState().paths).toEqual([]);
    } finally {
      cell.destroy();
      view.destroy();
      host.remove();
    }
  });

  it("ignores virtual paths in a focused notebook cell and keeps text-tab line bookmarks unchanged", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({ doc: "line one\nline two\n", parent: host });
    const cell = new EditorView({ doc: "x = 1\n", parent: host });
    _setActiveEditor({
      view,
      ctx: { doc: 1, path: "/p/a.ts", language: "", uiMode: null, readOnly: false },
    } as TextEditorHandle);
    activePathValue = "openidea-virtual://untitled";
    cell.focus();
    _setFocusedCellEditor(cell);
    try {
      await executeAction("navigate.toggleBookmark");
      await executeAction("bookmarks.toggleFileBookmark");
      expect(useBookmarks.getState().paths).toEqual([]);
      expect(useBookmarks.getState().items).toEqual([]);
      // Leaving the notebook cell restores normal line bookmarking on the text tab.
      _setFocusedCellEditor(null);
      activePathValue = "/p/a.ts";
      await executeAction("navigate.toggleBookmark");
      expect(useBookmarks.getState().items.map((b) => `${b.path}:${b.line}`)).toEqual(["/p/a.ts:0"]);
      expect(useBookmarks.getState().paths).toEqual([]);
    } finally {
      cell.destroy();
      view.destroy();
      host.remove();
    }
  });
});
