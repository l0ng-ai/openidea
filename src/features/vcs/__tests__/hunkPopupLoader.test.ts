import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EditorHunk } from "../gutter";
import { setHunkPopupHooks, showHunkPopup } from "../gutter";
import { installHunkPopup } from "../hunkPopupLoader";

const open = vi.hoisted(() => vi.fn());
const uninstall = vi.hoisted(() => vi.fn());
vi.mock("../HunkPopup", async () => {
  const gutter = await import("../gutter");
  return {
    installHunkPopup: () => {
      gutter.setHunkPopupHooks({ open, docChanged: () => {} });
      return uninstall;
    },
  };
});

const hunk = {} as EditorHunk;
let view: EditorView;
let dispose: () => void;
beforeEach(() => {
  view = new EditorView({ state: EditorState.create({ doc: "one\ntwo" }), parent: document.body });
  dispose = installHunkPopup();
});
afterEach(() => {
  dispose();
  setHunkPopupHooks(null);
  view.destroy();
  vi.clearAllMocks();
});
const loaded = () => vi.dynamicImportSettled();

it("opens the change that was clicked once the popup is loaded", async () => {
  showHunkPopup(view, hunk, "/p/a.ts", 4);
  expect(open).not.toHaveBeenCalled();
  await loaded();
  expect(open).toHaveBeenCalledExactlyOnceWith(view, hunk, "/p/a.ts", 4);
});

it("opens nothing when the document was edited or the feature stopped meanwhile", async () => {
  showHunkPopup(view, hunk, "/p/a.ts");
  view.dispatch({ changes: { from: 0, insert: "x" } });
  await loaded();
  expect(open).not.toHaveBeenCalled();

  dispose();
  expect(uninstall).toHaveBeenCalledTimes(1);
  dispose = installHunkPopup();
  showHunkPopup(view, hunk, "/p/a.ts");
  dispose();
  await loaded();
  expect(open).not.toHaveBeenCalled();
});
