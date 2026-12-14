import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "../src/editor/api";
import type { Diagnostic } from "../src/bindings";
import { commands } from "../src/platform/ipc";
import { setInvokeRoute } from "../src/platform/tauriCore";
import { lspDoc } from "../src/editor/lsp/lsp";
import { semanticExtension } from "../src/editor/lsp/semantic";
import { lspTheme } from "../src/editor/lsp/theme";
import { diagnosticsExtension, setFileDiagnostics } from "../src/editor/lsp/diagnostics";

// jdtls's tokens for two type references, `List` and `Map`: the semantic colour does not
// depend on resolution, the diagnostics do.
setInvokeRoute(() => null);
commands.lspSemanticTokens = async () => ({
  status: "ok",
  data: { tokenTypes: ["type"], tokenModifiers: [], data: [1, 4, 4, 0, 0, 2, 4, 3, 0, 0] },
});
const light = location.search.includes("light");
const style = document.createElement("style");
style.textContent =
  // A scheme's muted foreground, a type colour and the error underline (tokens.css is not loaded here).
  ":root {" +
  ` --fg-muted: ${light ? "#6c707e" : "#8c8f95"}; --syn-type: #871094;` +
  " --editor-error-decoration: underline wavy #fa6675; }\n";
document.head.append(style);

const PATH = "/p/Example.java";
const at = (line: number, col: number) => ({ line, col });
const diagnostic = (start: [number, number], end: [number, number], message: string): Diagnostic => ({
  range: { start: at(...start), end: at(...end) },
  severity: "error",
  message,
  source: "jdtls",
  code: null,
});
declare global {
  interface Window {
    showUnresolved(on: boolean): void;
  }
}
// jdtls before and after `import java.util.List;` is added: its error on `List` comes and goes.
window.showUnresolved = (on) =>
  setFileDiagnostics(PATH, "jdtls", on ? [diagnostic([1, 4], [1, 8], "List cannot be resolved to a type")] : []);
new EditorView({
  parent: document.body,
  doc: "class Example {\n    List values;\n    Map other;\n}",
  extensions: [
    lspTheme,
    lspDoc.of({ doc: 5, path: PATH, language: "java", uiMode: "Java", readOnly: false } as EditorDocContext),
    semanticExtension(),
    diagnosticsExtension(),
  ],
});
