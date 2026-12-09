import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { usePlatform } from "@/platform/platformInfo";
import { primarySelectionYield, yieldPrimarySelection } from "./primarySelection";

function editor(selection: EditorSelection, extensions = [primarySelectionYield]) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: "first line\nsecond line\nthird line",
      selection,
      extensions: [EditorState.allowMultipleSelections.of(true), ...extensions],
    }),
  });
  view.contentDOM.focus();
  return view;
}

describe("primary selection in an inactive window", () => {
  const initialOs = usePlatform.getState().os;
  afterEach(() => {
    vi.restoreAllMocks();
    usePlatform.setState({ os: initialOs });
    document.body.innerHTML = "";
  });

  it("gives up the editor's selection when the page's selection was cleared, keeping the carets", () => {
    const view = editor(EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.range(11, 17)], 1));
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    document.getSelection()!.removeAllRanges();
    expect(yieldPrimarySelection(view)).toBe(true);
    expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [5, 5],
      [17, 17],
    ]);
    expect(view.state.selection.mainIndex).toBe(1);
    view.destroy();
  });

  it("keeps the selection while the window is active, the range is still in the page or the editor lost focus", () => {
    const view = editor(EditorSelection.single(0, 5));
    document.getSelection()!.removeAllRanges();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    expect(yieldPrimarySelection(view)).toBe(false);
    hasFocus.mockReturnValue(false);
    const text = view.contentDOM.querySelector(".cm-line")!.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, 0, text, 5);
    expect(yieldPrimarySelection(view)).toBe(false);
    document.getSelection()!.removeAllRanges();
    view.contentDOM.blur();
    expect(yieldPrimarySelection(view)).toBe(false);
    expect(view.state.selection.main.empty).toBe(false);
    view.destroy();
  });

  it("runs on selection changes only on Linux", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    usePlatform.setState({ os: "macos" });
    const mac = editor(EditorSelection.single(0, 5));
    document.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    expect(mac.state.selection.main.empty).toBe(false);
    mac.destroy();
    usePlatform.setState({ os: "linux" });
    const linux = editor(EditorSelection.single(0, 5));
    document.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    expect(linux.state.selection.main).toMatchObject({ anchor: 5, head: 5 });
    linux.destroy();
  });
});
