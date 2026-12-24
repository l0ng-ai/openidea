import { afterEach, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { searchSelectionText } from "../index";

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
  expect(searchSelectionText()).toBe("first");
  const preview = view("fun second() {}", 4, 10);
  preview.contentDOM.focus();
  expect(searchSelectionText()).toBe("second");
  preview.contentDOM.blur();
  expect(searchSelectionText()).toBe("first");
});

it("takes text selected on the page, such as in an agent's reply, over the active editor's", () => {
  _setActiveEditor({ view: view("val first = 1", 4, 9) } as unknown as TextEditorHandle);
  const reply = document.createElement("p");
  reply.innerHTML = "call <code>private async turn()</code> once\nthen stop";
  document.body.append(reply);
  const selection = window.getSelection()!;

  selection.selectAllChildren(reply.querySelector("code")!);
  expect(searchSelectionText()).toBe("private async turn()");

  selection.selectAllChildren(reply);
  expect(searchSelectionText()).toBeNull();

  selection.removeAllRanges();
  expect(searchSelectionText()).toBe("first");
  reply.remove();
});
