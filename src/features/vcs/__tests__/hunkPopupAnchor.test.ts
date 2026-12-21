import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { LineHunk } from "@/bindings";
import { editorHunks, hunkField, setHunkPopupHooks, setHunksEffect, showHunkPopup } from "../gutter";
import * as hunkPopup from "../HunkPopup";

const doc = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

/** 20 changed lines starting on the 4th line (0-based line 3). */
const wide: LineHunk = {
  kind: "modified",
  start: 3,
  lines: 20,
  oldStart: 3,
  oldLines: 20,
  oldText: "old\n".repeat(20),
};
/** Two lines deleted above line 10: the lane marks the line that follows them. */
const deleted: LineHunk = { kind: "deleted", start: 9, lines: 0, oldStart: 9, oldLines: 2, oldText: "gone\ngone\n" };

/** One line is 20px tall, so the anchor line shows up in the numbers. */
function setup(hunk: LineHunk) {
  const view = new EditorView({ state: EditorState.create({ doc, extensions: [hunkField] }) });
  view.dispatch({ effects: setHunksEffect.of([hunk]) });
  const line = (pos: number) => view.state.doc.lineAt(pos).number;
  view.coordsAtPos = ((pos: number) => ({
    left: 0,
    right: 40,
    top: (line(pos) - 1) * 20,
    bottom: line(pos) * 20,
  })) as EditorView["coordsAtPos"];
  view.lineBlockAt = ((pos: number) => ({
    from: pos,
    to: pos,
    top: (line(pos) - 1) * 20,
    bottom: line(pos) * 20,
  })) as unknown as EditorView["lineBlockAt"];
  // jsdom measures nothing: a viewport tall enough to leave the clamp alone.
  view.scrollDOM.getBoundingClientRect = () => new DOMRect(0, 0, 800, 4000);
  return view;
}

describe("hunk popup anchor", () => {
  it("opens the popup on the line that was clicked, not at the end of the change", () => {
    const view = setup(wide);
    const opened: Array<{ at?: number }> = [];
    setHunkPopupHooks({ open: (_v, _h, _p, at) => void opened.push({ at }), docChanged: () => {} });
    const clicked = view.state.doc.line(10).from;
    showHunkPopup(view, editorHunks(view.state)[0]!, "a.json", clicked);
    setHunkPopupHooks(null);
    expect(opened[0]?.at).toBe(clicked);
    view.destroy();
  });

  it("hangs the popup under the clicked line, not under the change's last line", () => {
    const view = setup(wide);
    const clicked = view.state.doc.line(10).from;
    const rect = hunkPopup.hunkPopupAnchor(view, editorHunks(view.state)[0]!, clicked).getBoundingClientRect();
    // Line 10 is the ninth 20px line; the change's last line is the 23rd.
    expect({ top: rect.top, height: rect.height }).toEqual({ top: 180, height: 20 });
    view.destroy();
  });

  it("hangs it under the change's first line when stepping to another change", () => {
    const view = setup(wide);
    const rect = hunkPopup.hunkPopupAnchor(view, editorHunks(view.state)[0]!).getBoundingClientRect();
    expect({ top: rect.top, height: rect.height }).toEqual({ top: 60, height: 20 });
    view.destroy();
  });

  it("clamps a clicked line outside the change to the change itself", () => {
    const view = setup(wide);
    const hunk = editorHunks(view.state)[0]!;
    // The lane only opens the popup for a line of the change; anything else falls back to its first line.
    expect(hunkPopup.hunkPopupAnchorLine(view.state, hunk, view.state.doc.line(1).from).number).toBe(4);
    expect(hunkPopup.hunkPopupAnchorLine(view.state, hunk, view.state.doc.line(26).from).number).toBe(4);
    view.destroy();
  });

  it("keeps a deleted-only change above the marker's line", () => {
    const view = setup(deleted);
    const rect = hunkPopup
      .hunkPopupAnchor(view, editorHunks(view.state)[0]!, view.state.doc.line(10).from)
      .getBoundingClientRect();
    expect({ top: rect.top, height: rect.height }).toEqual({ top: 180, height: 0 });
    view.destroy();
  });
});
