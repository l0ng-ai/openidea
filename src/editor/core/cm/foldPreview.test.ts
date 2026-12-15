import { describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { lineNumbersShown } from "./foldPreview";
import { lineNumberMarkersOnly } from "./relativeLineNumbers";

function mount(extensions: Extension[]): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({ parent, state: EditorState.create({ doc: "a\nb\nc", extensions }) });
}

describe("fold preview line numbers", () => {
  it("numbers the preview when the gutter shows numbers", () => {
    const view = mount([lineNumbers()]);
    expect(lineNumbersShown(view)).toBe(true);
    view.destroy();
  });

  // With numbers off the gutter stays mounted for breakpoint markers (#8982), so its presence
  // alone must not make the preview numbered.
  it("leaves the preview unnumbered when the gutter is only there for breakpoint markers", () => {
    const view = mount([lineNumberMarkersOnly()]);
    expect(lineNumbersShown(view)).toBe(false);
    view.destroy();
  });
});
