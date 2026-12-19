import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { setDiagnostics } from "@codemirror/lint";
import { countsOf } from "./inspectionWidget";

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
