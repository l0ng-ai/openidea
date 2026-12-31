import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { _setActiveEditor, _setFocusedCellEditor, type TextEditorHandle } from "@/editor/api";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { activate } from "../index";
import { loadBookmarks, updateBookmarks, type Bookmark } from "../bookmarks/store";

const NEXT = "navigate.nextBookmarkInEditor";
const PREVIOUS = "navigate.prevBookmarkInEditor";
const path = "/p/b.ts";
const mark = (line: number, at = path): Bookmark => ({ path: at, line, text: "", created: 1 });

describe("Next and Previous Line Bookmark in Editor", () => {
  const openFile = vi.fn(async (_path: string, _options?: unknown) => {});
  let view: EditorView;
  let dispose: (() => void) | void;

  beforeEach(() => {
    localStorage.clear();
    loadBookmarks("/p");
    openFile.mockClear();
    provideEditorService({ openFile, activePath: () => path } as unknown as EditorService);
    useContextKeys.setState({ projectOpen: true }, true);
    dispose = activate();
    view = new EditorView({ doc: "0\n1\n2\n3\n4\n5\n6\n7\n8\n9", parent: document.body });
    _setActiveEditor({
      view,
      ctx: { doc: 1, path, language: "", uiMode: null, readOnly: false },
    } as TextEditorHandle);
  });

  afterEach(() => {
    _setFocusedCellEditor(null);
    _setActiveEditor(null);
    view.destroy();
    dispose?.();
    loadBookmarks(null);
    useContextKeys.setState({}, true);
  });

  /** The line the action opens from the caret's line, null when it opens nothing. */
  async function jump(action: string, from: number) {
    view.dispatch({ selection: { anchor: view.state.doc.line(from + 1).to } });
    openFile.mockClear();
    const enabled = isActionEnabled(getAction(action)!);
    await executeAction(action);
    const call = openFile.mock.calls[0];
    expect(enabled).toBe(!!call);
    if (!call) return null;
    expect(call[0]).toBe(path);
    return (call[1] as { selection: { line: number } }).selection.line;
  }

  it("goes through this file's bookmarks only, and round at its ends", async () => {
    updateBookmarks(() => [mark(1, "/p/a.ts"), mark(7), mark(2), mark(4), mark(5, "/p/c.ts")]);
    expect(await jump(NEXT, 0)).toBe(2);
    expect(await jump(NEXT, 2)).toBe(4);
    expect(await jump(NEXT, 5)).toBe(7);
    expect(await jump(NEXT, 7)).toBe(2);
    expect(await jump(NEXT, 9)).toBe(2);
    expect(await jump(PREVIOUS, 9)).toBe(7);
    expect(await jump(PREVIOUS, 7)).toBe(4);
    expect(await jump(PREVIOUS, 3)).toBe(2);
    expect(await jump(PREVIOUS, 2)).toBe(7);
    expect(await jump(PREVIOUS, 0)).toBe(7);
  });

  it("reaches a bookmark on the first line", async () => {
    updateBookmarks(() => [mark(0)]);
    expect(await jump(NEXT, 3)).toBe(0);
    expect(await jump(PREVIOUS, 3)).toBe(0);
  });

  it("does nothing on the file's only bookmark or without one", async () => {
    updateBookmarks(() => [mark(3), mark(4, "/p/a.ts")]);
    expect(await jump(NEXT, 3)).toBeNull();
    expect(await jump(PREVIOUS, 3)).toBeNull();
    updateBookmarks(() => [mark(4, "/p/a.ts")]);
    expect(await jump(NEXT, 0)).toBeNull();
    expect(await jump(PREVIOUS, 9)).toBeNull();
  });

  it("skips a bookmark whose line is gone", async () => {
    updateBookmarks(() => [mark(2), { ...mark(4), lost: true }, mark(6)]);
    expect(await jump(NEXT, 2)).toBe(6);
    expect(await jump(PREVIOUS, 6)).toBe(2);
    updateBookmarks(() => [{ ...mark(4), lost: true }]);
    expect(await jump(NEXT, 0)).toBeNull();
  });

  it("skips a bookmark past the end of the file", async () => {
    updateBookmarks(() => [mark(2), mark(5), mark(120)]);
    expect(await jump(NEXT, 5)).toBe(2);
    expect(await jump(PREVIOUS, 2)).toBe(5);
    updateBookmarks(() => [mark(120)]);
    expect(await jump(NEXT, 0)).toBeNull();
  });

  it("stays in the tab of a link to the file", async () => {
    updateBookmarks(() => [mark(2)]);
    _setActiveEditor({
      view,
      ctx: { doc: 1, path, language: "", uiMode: null, readOnly: false },
      tabPath: "/p/link.ts",
    } as TextEditorHandle);
    await executeAction(NEXT);
    expect(openFile).toHaveBeenCalledExactlyOnceWith(
      "/p/link.ts",
      expect.objectContaining({ selection: expect.objectContaining({ line: 2 }) }),
    );
  });

  it("does nothing in a notebook cell or without an editor", async () => {
    updateBookmarks(() => [mark(2)]);
    _setFocusedCellEditor(view);
    expect(await jump(NEXT, 0)).toBeNull();
    _setFocusedCellEditor(null);
    expect(await jump(NEXT, 0)).toBe(2);
    _setActiveEditor(null);
    expect(await jump(NEXT, 0)).toBeNull();
  });
});
