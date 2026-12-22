import { act } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { LineHunk } from "@/bindings";
import { changeMarkers, editorHunks, setHunksEffect, showHunkPopup } from "../gutter";
import { closeHunkPopup, installHunkPopup } from "../HunkPopup";

let cleanup: (() => void) | undefined;
afterEach(() => act(() => cleanup?.()));

async function open(doc: string, hunk: LineHunk) {
  const uninstall = installHunkPopup();
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: changeMarkers({ path: "/p/a.txt" } as Parameters<typeof changeMarkers>[0]),
    }),
  });
  cleanup = () => {
    uninstall();
    view.destroy();
  };
  view.dispatch({ effects: setHunksEffect.of([hunk]) });
  await act(async () => showHunkPopup(view, editorHunks(view.state)[0]!, "/p/a.txt"));
  return view;
}

const words = (root: ParentNode, selector: string) =>
  [...root.querySelectorAll<HTMLElement>(selector)].map((el) => el.textContent);
const original = () => words(document, "[role='region'] mark");
/** What the popup marks in the editor: spans of a changed line. */
const current = (view: EditorView) => words(view.contentDOM, ".cm-line span");

const modified: LineHunk = {
  kind: "modified",
  start: 1,
  lines: 1,
  oldStart: 1,
  oldLines: 1,
  oldText: "Indexed all files today\n",
};

describe("changed words of the hunk popup", () => {
  it("marks the old words in the popup and the new ones in the editor until it closes", async () => {
    const view = await open("a\nProcessed all entries today\nb\n", modified);
    expect(original()).toEqual(["Indexed", "files"]);
    expect(current(view)).toEqual(["Processed", "entries"]);
    await act(async () => closeHunkPopup());
    expect(current(view)).toEqual([]);
  });

  it("drops the marks with the popup when the document changes", async () => {
    const view = await open("a\nProcessed all entries today\nb\n", modified);
    await act(async () => view.dispatch({ changes: { from: 0, insert: "x" } }));
    expect(document.querySelector("[role='region']")).toBeNull();
    expect(current(view)).toEqual([]);
  });

  it("marks nothing for lines that were only added", async () => {
    const view = await open("a\nnew line\nb\n", { ...modified, kind: "added", oldLines: 0, oldText: "" });
    expect(current(view)).toEqual([]);
  });
});
