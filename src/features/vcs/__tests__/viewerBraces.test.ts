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

function marks(readOnly: boolean, highlightBraces?: boolean): string[] {
  if (highlightBraces !== undefined)
    useProject.setState({ settings: { editor: { codeEditing: { highlightBraces } } } as unknown as Settings });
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
  return [...view.contentDOM.querySelectorAll(".cm-matchingBracket")].map((m) => m.textContent ?? "");
}

describe("viewer bracket matching", () => {
  it.each([true, false])("marks both braces next to the caret (readOnly %s)", (readOnly) => {
    expect(marks(readOnly)).toEqual(["{", "}"]);
  });

  it("marks nothing when Highlight Braces is off", () => {
    expect(marks(true, false)).toEqual([]);
  });
});
