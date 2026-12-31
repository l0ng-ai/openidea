/** Change Under Caret: the change marker's popup, opened from the keyboard. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeFolding, foldEffect } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { LineHunk } from "@/bindings";
import { _addEditor, _removeEditor, _setActiveEditor, type EditorDocContext } from "@/editor/api";
import { getAction, isActionEnabled } from "@/platform/actions";
import { registerVcsActions } from "../actions";
import { hunkField, setHunkPopupHooks, setHunksEffect } from "../gutter";

const doc = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
const modified: LineHunk = { kind: "modified", start: 2, lines: 3, oldStart: 2, oldLines: 1, oldText: "old\n" };
const deleted: LineHunk = { kind: "deleted", start: 8, lines: 0, oldStart: 6, oldLines: 1, oldText: "gone\n" };
const deletedAtEnd: LineHunk = { kind: "deleted", start: 12, lines: 0, oldStart: 10, oldLines: 1, oldText: "gone\n" };

let cleanup: (() => void)[] = [];
let opened: { kind: string; path: string; line: number }[] = [];

beforeEach(() => {
  opened = [];
  setHunkPopupHooks({
    open: (view, hunk, path, at) =>
      void opened.push({ kind: hunk.kind, path, line: view.state.doc.lineAt(at ?? hunk.from).number }),
    docChanged: () => {},
  });
  cleanup = [registerVcsActions(), () => setHunkPopupHooks(null)];
});
afterEach(() => cleanup.forEach((off) => off()));

function openEditor(hunks: LineHunk[]) {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [hunkField, codeFolding()] }),
    parent: document.body,
  });
  view.dispatch({ effects: setHunksEffect.of(hunks) });
  const ctx = { path: "/p/a.txt", language: "plaintext", doc: 1 } as unknown as EditorDocContext;
  const handle = { view, ctx };
  _addEditor(handle);
  _setActiveEditor(handle);
  cleanup.push(() => {
    _removeEditor(handle);
    view.destroy();
  });
  return view;
}

const caretOn = (view: EditorView, line: number, column = 0) =>
  view.dispatch({ selection: { anchor: view.state.doc.line(line).from + column } });
const action = () => getAction("vcs.showCurrentChange")!;
const enabled = () => action().enabled?.({ arg: undefined, ctx: {} });
async function show() {
  await action().run({ arg: undefined, ctx: {} });
  await new Promise((resolve) => requestAnimationFrame(resolve));
}

describe("vcs.showCurrentChange", () => {
  it("opens the popup of the change on the caret's line, under that line", async () => {
    const view = openEditor([modified, deleted]);
    caretOn(view, 4, 3);
    expect(enabled()).toBe(true);
    await show();
    expect(opened).toEqual([{ kind: "modified", path: "/p/a.txt", line: 4 }]);
  });

  it("finds deleted lines on the line their marker is on, also at the end of the file", async () => {
    const view = openEditor([deleted, deletedAtEnd]);
    caretOn(view, 9);
    await show();
    caretOn(view, 12, 2);
    await show();
    expect(opened.map((o) => [o.kind, o.line])).toEqual([
      ["deleted", 9],
      ["deleted", 12],
    ]);
  });

  it("is disabled and opens nothing on unchanged lines next to a change", async () => {
    const view = openEditor([modified]);
    caretOn(view, 2);
    expect(enabled()).toBe(false);
    await show();
    caretOn(view, 6);
    expect(enabled()).toBe(false);
    await show();
    expect(opened).toEqual([]);
  });

  it("is disabled without an editor", () => {
    expect(enabled()).toBe(false);
  });

  it("opens the change hidden in a fold from the folded line, where its marker is", async () => {
    const view = openEditor([modified]);
    view.dispatch({ effects: foldEffect.of({ from: view.state.doc.line(1).to, to: view.state.doc.line(6).to }) });
    caretOn(view, 1);
    expect(enabled()).toBe(true);
    await show();
    // End puts the caret after the fold, on its hidden last line.
    view.dispatch({ selection: { anchor: view.state.doc.line(6).to } });
    expect(enabled()).toBe(true);
    await show();
    const popup = { kind: "modified", path: "/p/a.txt", line: 1 };
    expect(opened).toEqual([popup, popup]);
  });

  it("runs for linked files without a repository, but not from a focused diff or embedded editor", () => {
    const view = openEditor([modified]);
    caretOn(view, 4);
    const available = (ctx: Record<string, boolean>) => isActionEnabled(action(), ctx);
    expect(available({ vcsAvailable: true })).toBe(true);
    expect(available({ projectOpen: true })).toBe(true);
    expect(available({ projectOpen: true, gitDisabled: true })).toBe(false);
    expect(available({ vcsAvailable: true, diffEditorFocus: true })).toBe(false);
    expect(available({ vcsAvailable: true, embeddedEditorFocus: true })).toBe(false);
  });

  it("opens nothing when the change goes away before the popup is placed", async () => {
    const view = openEditor([modified]);
    caretOn(view, 4);
    const frame = vi.spyOn(window, "requestAnimationFrame");
    const shown = show();
    view.dispatch({ effects: setHunksEffect.of([]) });
    await shown;
    expect(frame).toHaveBeenCalled();
    expect(opened).toEqual([]);
    frame.mockRestore();
  });
});
