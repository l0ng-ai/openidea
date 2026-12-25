import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type SelectionRange } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

// Guards our `@codemirror/view` patch (patches/@codemirror__view.patch): line gaps hide the parts of
// long unwrapped lines outside the viewport, and while a scroll target is set every long line renders
// the part at the target's x. Soft-wrapped lines never get line gaps: a mid-line block spacer widget
// breaks NodeBuilder's height model and makes posAtCoords and scrolling drift away from the DOM.
const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const LINE = Array.from({ length: 2_000 }, (_, i) => `(${i},'row ${i}')`).join(",");

function editor(doc: string, wrap = false) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const v = new EditorView({
    state: EditorState.create({ doc, extensions: wrap ? [EditorView.lineWrapping] : [] }),
    parent,
  });
  views.push(v);
  return v;
}

/** Selects `range` with `scrollIntoView` and runs the measure pass (jsdom has no frames to run it). */
function scrollTo(v: EditorView, range: SelectionRange) {
  v.dispatch({ selection: EditorSelection.create([range]), scrollIntoView: true });
  (v as unknown as { measure(): void }).measure();
}

const lineTexts = (v: EditorView) => [...v.contentDOM.querySelectorAll(".cm-line")].map((l) => l.textContent!);

describe("line gaps", () => {
  it("keeps the long lines' starts while Shift+Down extends the selection", () => {
    const v = editor(Array.from({ length: 5 }, (_, i) => `${i}${LINE}`).join("\n"));
    for (let n = 2; n <= 5; n++) {
      // The head is at the start of line n: every line renders its start.
      scrollTo(v, EditorSelection.range(0, v.state.doc.line(n).from));
      expect(lineTexts(v).map((t) => t.slice(0, 1))).toEqual(["0", "1", "2", "3", "4"]);
    }
  });

  it("renders the long lines' ends when the caret jumps to the end of the last one", () => {
    const v = editor(Array.from({ length: 5 }, (_, i) => `${i}${LINE}END${i}`).join("\n"));
    // Ctrl+End: the target is the end of the last line, so every line of that length shows its end.
    scrollTo(v, EditorSelection.cursor(v.state.doc.length));
    expect(lineTexts(v).map((t, i) => t.endsWith(`END${i}`))).toEqual([true, true, true, true, true]);
  });

  it("never puts line-gap spacers into soft-wrapped lines", () => {
    const long = `  ${LINE}${LINE}${LINE}`;
    const v = editor(`${"short line\n".repeat(5)}${long}\n`, true);
    (v as unknown as { measure(): void }).measure();
    const gapCount = (v as unknown as { viewState: { lineGaps: unknown[] } }).viewState.lineGaps.length;
    expect(gapCount).toBe(0);
    expect(lineTexts(v)).toContain(long);
    expect(v.contentDOM.querySelectorAll(".cm-line > div")).toHaveLength(0);
  });

  it("disables soft-wrap line gaps in both ESM and CJS builds of the patch", () => {
    const patch = readFileSync(resolve(import.meta.dirname, "../../../../patches/@codemirror__view.patch"), "utf8");
    for (const file of ["index.cjs", "index.js"]) {
      const start = patch.indexOf(`diff --git a/dist/${file} b/dist/${file}`);
      const next = patch.indexOf("diff --git ", start + 1);
      const section = patch.slice(start, next < 0 ? patch.length : next);
      expect(section).toContain("+        if (wrapping)\n+            return [];");
    }
  });
});
