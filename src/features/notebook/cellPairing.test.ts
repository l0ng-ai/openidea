import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { insertBracket } from "@codemirror/autocomplete";
import { python } from "@codemirror/legacy-modes/mode/python";
import { StreamLanguage } from "@codemirror/language";
import { validateEditorExtras } from "@/platform/editorSettings";
import type { EditorSettings } from "@/platform/ipc";
import { cellPairing } from "./cellPairing";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An editor with the pairing `CellEditor.tsx` gives a cell of `type`. */
function cell(text: string, smartKeys: Record<string, unknown> = {}, type = "code") {
  const extensions: Extension[] = [
    cellPairing(validateEditorExtras({ smartKeys }) as EditorSettings, type),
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

  it("deletes an empty pair with one Backspace", () => {
    const view = cell("");
    type(view, "(");
    expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Backspace" }), "editor")).toBe(true);
    expect(view.state.doc.toString()).toBe("");
  });

  it("leaves Markdown cells alone", () => {
    const view = cell("()", {}, "markdown");
    view.dispatch({ selection: EditorSelection.cursor(1) });
    expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Backspace" }), "editor")).toBe(false);
  });
});
