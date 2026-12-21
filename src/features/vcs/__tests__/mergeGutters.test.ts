import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { mergeChangeType, mergeWords, resultMarks, sideMarks, syncSide } from "../mergeGutters";
import { applyTo, mergeField, startMerge } from "../mergeModel";

const lines = (...l: string[]) => l.map((x) => `${x}\n`).join("");
const views: EditorView[] = [];

afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

function view(doc: string, extensions: Extension) {
  const v = new EditorView({ state: EditorState.create({ doc, extensions }), parent: document.body });
  views.push(v);
  return v;
}

/** Each line of the pane with the type it is painted in (`fine`: the lighter colour), and its points. */
const painted = (v: EditorView) =>
  [...v.contentDOM.children].map((el) => {
    if (el.classList.contains("cm-merge-point"))
      return `— ${[...el.classList].find((c) => c.startsWith("cm-merge-point-"))!.slice("cm-merge-point-".length)}`;
    const type = [...el.classList].find((c) => /^cm-mergeLine-(?!fine)/.test(c))?.slice("cm-mergeLine-".length);
    const fine = el.classList.contains("cm-mergeLine-fine") ? " fine" : "";
    const resolved = el.classList.contains("cm-merge-resolved") ? " resolved" : "";
    return `${el.textContent}${type ? ` [${type}${fine}]` : ""}${resolved}`;
  });

const gutterTypes = (v: EditorView) =>
  [...v.dom.querySelectorAll(".cm-gutterElement")]
    .flatMap((el) => [...el.classList].filter((c) => c.startsWith("cm-mergeGutter-")))
    .filter((c, i, all) => all.indexOf(c) === i);

// One change of each type: yours inserts, theirs modifies and deletes, and both change one line.
const BASE = lines("a", "b", "c", "d", "e", "f", "g", "h", "i");
const OURS = lines("a", "new", "b", "c", "d", "mine", "f", "g", "h", "i");
const THEIRS = lines("a", "b", "C", "d", "theirs", "f", "g", "i");

function setup() {
  const start = startMerge(OURS, BASE, THEIRS);
  const words = mergeWords(BASE, OURS, THEIRS);
  const result = view(start.text, [mergeField.init(() => start.changes), resultMarks(words), lineNumbers()]);
  const ours = view(OURS, sideMarks("left", words));
  const theirs = view(THEIRS, sideMarks("right", words));
  const sync = () => {
    const changes = result.state.field(mergeField);
    ours.dispatch({ effects: syncSide.of(changes) });
    theirs.dispatch({ effects: syncSide.of(changes) });
  };
  sync();
  return { result, ours, theirs, sync };
}

describe("merge change colours", () => {
  // TextMergeChange.getDiffType: a conflict, else how the changed side differs from the base.
  it("types each change as IDEA's merge viewer does", () => {
    const { changes } = startMerge(OURS, BASE, THEIRS);
    expect(changes.map(mergeChangeType)).toEqual(["inserted", "modified", "conflict", "deleted"]);
  });

  it("paints each change of the result in the colour of its type", () => {
    const { result } = setup();
    expect(painted(result)).toEqual([
      "a",
      "— inserted",
      "b",
      "c [modified fine]",
      "d",
      "e [conflict fine]",
      "f",
      "g",
      "h [deleted]",
      "i",
      "",
    ]);
    expect(gutterTypes(result)).toEqual([
      "cm-mergeGutter-inserted",
      "cm-mergeGutter-modified",
      "cm-mergeGutter-fine",
      "cm-mergeGutter-conflict",
      "cm-mergeGutter-deleted",
    ]);
    // The point of a change without lines here runs across the gutter too, beside no line number.
    const point = result.dom.querySelector(".cm-lineNumbers .cm-gutterElement.cm-mergeGutter-inserted");
    expect(point?.textContent).toBe("");
  });

  // IDEA never shows the base's text in a side pane: a side that removed lines has a point there.
  it("paints only a side's own lines, with a point where it removed some", () => {
    const { ours, theirs } = setup();
    expect(painted(ours)).toEqual([
      "a",
      "new [inserted]",
      "b",
      "c",
      "d",
      "mine [conflict fine]",
      "f",
      "g",
      "h",
      "i",
      "",
    ]);
    expect(painted(theirs)).toEqual([
      "a",
      "b",
      "C [modified fine]",
      "d",
      "theirs [conflict fine]",
      "f",
      "g",
      "— deleted",
      "i",
      "",
    ]);
    expect(ours.contentDOM.querySelector(".cm-deletedChunk, .cm-diffChunkRows")).toBeNull();
  });

  it("drops a side's colours once that side is accepted, and dims a resolved change in the result", () => {
    const { result, ours, theirs, sync } = setup();
    // The conflict: take yours and resolve it.
    result.dispatch(applyTo(result.state, [2], { type: "accept", side: "left", resolve: true })!);
    sync();
    expect(painted(ours)).toContain("mine");
    expect(painted(theirs)).toContain("theirs");
    expect(painted(result)).toContain("mine resolved");
    // The deletion of theirs: ignore it.
    result.dispatch(applyTo(result.state, [3], { type: "ignore", side: "right" })!);
    sync();
    expect(painted(theirs)).not.toContain("— deleted");
    expect(painted(result)).toContain("h resolved");
  });

  it("paints no words, and no lighter colour, without a base to compare with", () => {
    const start = startMerge(OURS, "", THEIRS);
    const result = view(start.text, [mergeField.init(() => start.changes), resultMarks(null)]);
    expect(painted(result).some((l) => l.includes("fine"))).toBe(false);
  });
});
