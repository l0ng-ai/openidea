import { afterEach, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { editorSelectionText } from "../index";

const views: EditorView[] = [];
const view = (doc: string, from: number, to: number) => {
  const v = new EditorView({
    state: EditorState.create({ doc, selection: EditorSelection.single(from, to) }),
    parent: document.body,
  });
  views.push(v);
  return v;
};
afterEach(() => {
  _setActiveEditor(null);
  views.splice(0).forEach((v) => v.destroy());
});

it("takes the selection of the focused editor, such as the Find in Files preview, over the active one", () => {
  const main = view("val first = 1", 4, 9);
  _setActiveEditor({ view: main } as unknown as TextEditorHandle);
  expect(editorSelectionText()).toBe("first");
  const preview = view("fun second() {}", 4, 10);
  preview.contentDOM.focus();
  expect(editorSelectionText()).toBe("second");
  preview.contentDOM.blur();
  expect(editorSelectionText()).toBe("first");
});
