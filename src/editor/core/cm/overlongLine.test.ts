import { afterEach, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeSoftWraps } from "./prefs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

function make(doc: string, indent = true) {
  const view = new EditorView({ state: EditorState.create({ doc, extensions: codeSoftWraps(true, indent) }) });
  views.push(view);
  return { view, wraps: () => view.contentDOM.classList.contains("cm-lineWrapping") };
}
const LONG = "x".repeat(200_001);

it.each([true, false])("does not wrap a document with an overlong line (indent: %s)", (indent) => {
  expect(make(`a\n${"x".repeat(200_000)}\n${"b\n".repeat(200)}`, indent).wraps()).toBe(true);
  expect(make(`a\n  ${LONG}\nb`, indent).wraps()).toBe(false);
});

it("follows edits", () => {
  const { view, wraps } = make("a\nb\nc");
  view.dispatch({ changes: { from: 2, insert: LONG } });
  expect(wraps()).toBe(false);
  view.dispatch({ changes: { from: 0, insert: "x" } });
  expect(wraps()).toBe(false);
  view.dispatch({ changes: { from: 100_000, insert: "\n" } });
  expect(wraps()).toBe(true);
  // Joined again.
  view.dispatch({ changes: { from: 100_000, to: 100_001 } });
  expect(wraps()).toBe(false);
});
