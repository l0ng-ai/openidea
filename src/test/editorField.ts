import { act } from "@testing-library/react";
import { EditorView } from "@codemirror/view";

function viewOf(field: HTMLElement): EditorView {
  const dom = field.closest<HTMLElement>(".cm-editor");
  const view = dom && EditorView.findFromDOM(dom);
  if (!view) throw new Error("not an editor-based field");
  return view;
}

/** Replaces the text of an editor-based field (`src/editor/TextField.tsx`) as typing would. */
export function setFieldText(field: HTMLElement, text: string) {
  const view = viewOf(field);
  act(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: text.length },
      userEvent: "input.type",
    });
  });
}

/** The text of an editor-based field, as a textarea's value. */
export function fieldValue(field: HTMLElement): string {
  return viewOf(field).state.doc.toString();
}
