import { describe, expect, it } from "vitest";
import { EditorState, type StateField } from "@codemirror/state";
import { Language } from "@codemirror/language";
import { propertiesLanguage } from "./properties";
import { pasteReindentFilter } from "./prefs";

type InternalLanguageState = {
  context: {
    updateViewport(vp: { from: number; to: number }): void;
  };
};

const languageStateField = (Language as unknown as { state: StateField<InternalLanguageState> }).state;

function shrinkViewport(state: EditorState, to: number) {
  state.field(languageStateField).context.updateViewport({ from: 0, to });
}

describe("propertiesLanguage incremental parsing", () => {
  it("does not leak skipped ranges across speculative state updates when viewport is shorter than the document", () => {
    const doc = "# \\u4e2d\\u6587\n" + "app.key=value\n".repeat(210);
    const state = EditorState.create({ doc, extensions: [propertiesLanguage] });
    shrinkViewport(state, 500);

    // A speculative update that grows the document must not mutate the base state's skipped array.
    const speculative = state.update({ changes: { from: 0, insert: "\\u4e2d\\u6587" } }).state;
    expect(speculative.doc.length).toBe(doc.length + 12);

    // Subsequent edits against the original state must still map cleanly.
    const next = state.update({ changes: { from: 0, insert: "x" } }).state;
    expect(next.doc.length).toBe(doc.length + 1);
  });

  it("handles pasting into a .properties file with indentEachLine when the file extends past the viewport", () => {
    const doc = "# \\u4e2d\\u6587\n" + "app.key=value\n".repeat(210);
    const state = EditorState.create({
      doc,
      extensions: [propertiesLanguage, pasteReindentFilter("indentEachLine")],
    });
    shrinkViewport(state, 500);

    const pasted = state.update({
      changes: { from: 0, insert: "k=\\u4e2d" },
      userEvent: "input.paste",
    }).state;
    expect(pasted.doc.length).toBe(doc.length + 8);
    expect(pasted.doc.sliceString(0, 8)).toBe("k=\\u4e2d");
  });
});
