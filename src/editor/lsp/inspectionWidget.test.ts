import { describe, expect, it } from "vitest";
import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { countsOf, needsRecount } from "./inspectionWidget";

const unrelatedEffect = StateEffect.define<number>();

function stateWith(doc: string, diagnostics: readonly Diagnostic[]): EditorState {
  const state = EditorState.create({ doc });
  return state.update(setDiagnostics(state, diagnostics)).state;
}

describe("countsOf", () => {
  it("counts an unused-code warning, as IDEA does, but not an unused-code info or hint", () => {
    const view = new EditorView({ state: EditorState.create({ doc: "import java.util.List;\nlet x = 1;" }) });
    const unused = "cm-lsp-unnecessary";
    view.dispatch(
      setDiagnostics(view.state, [
        { from: 7, to: 21, severity: "warning", message: "never used", markClass: unused },
        { from: 0, to: 6, severity: "info", message: "Unused import", markClass: unused },
        { from: 27, to: 28, severity: "hint", message: "never read", markClass: unused },
        { from: 0, to: 6, severity: "error", message: "problem" },
      ]),
    );
    expect(countsOf(view)).toEqual({ error: 1, warning: 1, info: 0, typo: 0 });
    view.destroy();
  });
});

describe("needsRecount", () => {
  const doc = "abcdefghijklmnopqrst";
  const diagnostic: Diagnostic = { from: 4, to: 16, severity: "error", message: "problem" };

  it("returns false for a transaction with only an unrelated effect", () => {
    const state = stateWith(doc, [diagnostic]);
    const tr = state.update({ effects: unrelatedEffect.of(1) });
    expect(needsRecount([tr])).toBe(false);
  });

  it("returns false for a pure insertion before or inside a diagnostic mark", () => {
    const state = stateWith(doc, [diagnostic]);
    const before = state.update({ changes: { from: 0, insert: "x" } });
    const inside = state.update({ changes: { from: 8, insert: "x" } });
    expect(needsRecount([before])).toBe(false);
    expect(needsRecount([inside])).toBe(false);
  });

  it("returns true when a deletion drops the marked range", () => {
    const state = stateWith(doc, [diagnostic]);
    const tr = state.update({ changes: { from: 4, to: 16 } });
    expect(needsRecount([tr])).toBe(true);
  });

  it("returns true when diagnostics are replaced at the same count", () => {
    const state = stateWith(doc, [diagnostic]);
    const tr = state.update(
      setDiagnostics(state, [{ from: 4, to: 16, severity: "warning", message: "other problem" }]),
    );
    expect(needsRecount([tr])).toBe(true);
  });

  it("returns true when the transaction reconfigures the state", () => {
    const state = stateWith(doc, [diagnostic]);
    const tr = state.update({ effects: StateEffect.reconfigure.of([]) });
    expect(needsRecount([tr])).toBe(true);
  });

  it("returns true when overlapping diagnostics lose a mapped entry", () => {
    const overlapping = "abcdefghijklmnopqrstuvwxyz0123456789abcd";
    const state = stateWith(overlapping, [
      { from: 0, to: 20, severity: "error", message: "first" },
      { from: 10, to: 30, severity: "warning", message: "second" },
    ]);
    // Deleting [0, 10] drops the first overlapping segment (0-10) while both diagnostics stay active.
    const tr = state.update({ changes: { from: 0, to: 10 } });
    expect(needsRecount([tr])).toBe(true);
  });
});
