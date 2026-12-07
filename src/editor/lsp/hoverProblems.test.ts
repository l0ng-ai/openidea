/** Problems a feature marks on its own text (database console) show in the editor hover like diagnostics. */
import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { setDiagnostics } from "@codemirror/lint";
import { problemProviders } from "@/editor/api";
import { useProject } from "@/platform/project";
import { diagnosticsExtension, toLintDiagnostics } from "./diagnostics";
import { hoverSource } from "./hover";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
  useProject.setState({ settings: null });
  document.body.replaceChildren();
});

function editor() {
  const state = EditorState.create({
    doc: "DELETE FROM t WHERE 1=1",
    extensions: [problemProviders.of(() => [{ from: 20, to: 23, severity: "warning", message: "Unsafe query" }])],
  });
  return (view = new EditorView({ state, parent: document.body.appendChild(document.createElement("div")) }));
}

function diagnosticEditor() {
  const state = EditorState.create({
    doc: "in.readAllBytes();",
    extensions: [diagnosticsExtension()],
  });
  view = new EditorView({ state, parent: document.body.appendChild(document.createElement("div")) });
  const lint = toLintDiagnostics(view.state.doc, [
    {
      severity: "error",
      message: "No method `readAllBytes` on type `ServletInputStream`",
      range: { start: { line: 0, col: 3 }, end: { line: 0, col: 15 } },
      source: "java-analyzer",
      code: "unresolved-method",
    },
  ]);
  view.dispatch(setDiagnostics(view.state, lint));
  return view;
}

describe("contributed problems in the hover", () => {
  it("shows the problem under the pointer with its severity icon and no quick-fix links", async () => {
    const tip = await hoverSource(editor(), 21);
    expect(tip).toMatchObject({ pos: 20, end: 23 });
    const { dom } = tip!.create();
    const row = dom.querySelector(".cm-lsp-diag-warning")!;
    expect(row.querySelector(".cm-lsp-diag-message")?.textContent).toBe("Unsafe query");
    expect(row.querySelector(".cm-lsp-diag-icon")).not.toBeNull();
    expect(dom.querySelector(".cm-lsp-link-button")).toBeNull();
  });

  it("stays out away from the problem", async () => {
    expect(await hoverSource(editor(), 3)).toBeNull();
  });
});

describe("diagnostic source line in the hover", () => {
  it("shows the diagnostic source and code by default", async () => {
    const tip = await hoverSource(diagnosticEditor(), 6);
    expect(tip).not.toBeNull();
    const { dom } = tip!.create();
    const row = dom.querySelector(".cm-lsp-diag-error")!;
    expect(row.querySelector(".cm-lsp-diag-message")?.textContent).toBe(
      "No method `readAllBytes` on type `ServletInputStream`",
    );
    expect(row.querySelector(".cm-lsp-diag-source")?.textContent).toBe("java-analyzer unresolved-method");
    expect(row.querySelector(".cm-lsp-diag-actions")).not.toBeNull();
  });

  it("hides the diagnostic source line when editor.codeEditing.showDiagnosticSourceOnHover is false", async () => {
    useProject.setState({
      settings: { editor: { codeEditing: { showDiagnosticSourceOnHover: false } } } as never,
    });
    const tip = await hoverSource(diagnosticEditor(), 6);
    expect(tip).not.toBeNull();
    const { dom } = tip!.create();
    const row = dom.querySelector(".cm-lsp-diag-error")!;
    expect(row.querySelector(".cm-lsp-diag-message")?.textContent).toBe(
      "No method `readAllBytes` on type `ServletInputStream`",
    );
    expect(row.querySelector(".cm-lsp-diag-source")).toBeNull();
    expect(row.querySelector(".cm-lsp-diag-actions")).not.toBeNull();
  });
});
