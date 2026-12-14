import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { viewerBase } from "../cm";

const previous = useProject.getState().settings;
const views: EditorView[] = [];

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useProject.setState({ settings: previous });
});

const setBraces = (highlightBraces: boolean) =>
  useProject.setState({ settings: { editor: { codeEditing: { highlightBraces } } } as unknown as Settings });

const marked = (view: EditorView) =>
  [...view.contentDOM.querySelectorAll(".cm-matchingBracket")].map((m) => m.textContent ?? "");

function pane(readOnly: boolean, highlightBraces: boolean): EditorView {
  setBraces(highlightBraces);
  const doc = "f() {\n  x\n}";
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: doc.indexOf("{") },
      extensions: [javascript(), viewerBase({ readOnly })],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const marks = (readOnly: boolean, highlightBraces: boolean) => marked(pane(readOnly, highlightBraces));

describe("viewer bracket matching", () => {
  it.each([true, false])("marks both braces next to the caret (readOnly %s)", (readOnly) => {
    expect(marks(readOnly, true)).toEqual(["{", "}"]);
  });

  it("marks nothing when Highlight Braces is off", () => {
    expect(marks(true, false)).toEqual([]);
  });

  it("follows the setting live", () => {
    const view = pane(true, true);
    expect(marked(view)).toEqual(["{", "}"]);
    setBraces(false);
    expect(marked(view)).toEqual([]);
    setBraces(true);
    expect(marked(view)).toEqual(["{", "}"]);
  });

  it("defines the brace background variable", () => {
    const view = pane(true, true);
    expect(getComputedStyle(view.dom).getPropertyValue("--editor-brace")).not.toBe("");
  });
});
