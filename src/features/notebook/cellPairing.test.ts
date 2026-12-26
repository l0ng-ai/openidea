import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { closeBrackets, insertBracket } from "@codemirror/autocomplete";
import { python } from "@codemirror/legacy-modes/mode/python";
import { StreamLanguage } from "@codemirror/language";
import { pairingExtension } from "@/editor/core/cm/prefs";
import { editorPrefs, validateEditorExtras } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** A code cell's editor: `closeBrackets()` plus the pairing of `CellEditor.tsx`. */
function cell(text: string, smartKeys: Record<string, unknown> = {}) {
  const extensions: Extension[] = [
    closeBrackets(),
    ...pairingExtension({
      prefs: editorPrefs({ editor: validateEditorExtras({ smartKeys }) }),
      language: "python",
      readOnly: false,
    }),
    StreamLanguage.define(python),
  ];
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      selection: EditorSelection.cursor(text.length),
      extensions,
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

describe("Notebook code cell pairing", () => {
  const initial = useProject.getState().settings;
  afterEach(() => useProject.setState({ settings: initial }));

  /** `insertBracket` is what closeBrackets runs for a typed character. */
  const type = (v: EditorView, ch: string) => {
    const tr = insertBracket(v.state, ch);
    if (tr) v.dispatch(tr);
    return v.state.doc.toString();
  };

  it("pairs brackets and quotes as the regular editor does", () => {
    expect(type(cell(""), "(")).toBe("()");
    expect(type(cell(""), "[")).toBe("[]");
    expect(type(cell(""), "{")).toBe("{}");
    expect(type(cell(""), '"')).toBe('""');
    expect(type(cell(""), "'")).toBe("''");
  });

  it("follows the Smart Keys settings", () => {
    const off = { pairBrackets: false, pairQuotes: false };
    expect(type(cell("", off), "(")).toBe("");
    expect(type(cell("", off), '"')).toBe("");
    expect(type(cell("", off), "'")).toBe("");
  });

  it("still pairs quotes when only brackets are off", () => {
    const noBrackets = { pairBrackets: false };
    expect(type(cell("", noBrackets), "(")).toBe("");
    expect(type(cell("", noBrackets), '"')).toBe('""');
  });
});
