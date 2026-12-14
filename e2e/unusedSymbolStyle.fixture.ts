import { EditorView } from "@codemirror/view";
import type { Diagnostic } from "../src/bindings";
import { commands } from "../src/platform/ipc";
import { setInvokeRoute } from "../src/platform/tauriCore";
import { schemeCss } from "../src/platform/colorScheme";
import { lspDoc } from "../src/editor/lsp/lsp";
import { semanticExtension } from "../src/editor/lsp/semantic";
import { lspTheme } from "../src/editor/lsp/theme";
import { diagnosticsExtension, setFileDiagnostics } from "../src/editor/lsp/diagnostics";

// jdtls's tokens for four fields, one per line: instance, instance final, static, static final.
setInvokeRoute(() => null);
commands.lspSemanticTokens = async () => ({
  status: "ok",
  data: {
    tokenTypes: ["property"],
    tokenModifiers: ["static", "readonly"],
    data: [0, 0, 5, 0, 0, 1, 0, 4, 0, 2, 2, 0, 6, 0, 1, 3, 0, 3, 0, 3],
  },
});
const style = document.createElement("style");
style.textContent =
  // Islands Dark's unused colour and error / warning underlines (tokens.css is not loaded here).
  ":root { --fg-unused: #6f737a; --editor-error-decoration: underline wavy #fa6675;" +
  " --editor-warning-decoration: underline wavy #f2c55c; }\n" +
  schemeCss("dark", {
    dark: {
      "java.instanceField": { foreground: "#871094" },
      "java.staticField": { foreground: "#871094" },
      "java.instanceFinalField": { foreground: "#cc7832" },
    },
  });
document.head.append(style);

const PATH = "/p/A.java";
const at = (line: number, col: number) => ({ line, col });
const diag = (
  start: [number, number],
  end: [number, number],
  severity: Diagnostic["severity"],
  unnecessary: boolean,
): Diagnostic => ({
  range: { start: at(...start), end: at(...end) },
  severity,
  message: unnecessary ? "never used" : "problem",
  source: "java-analyzer",
  code: null,
  unnecessary,
});
declare global {
  interface Window {
    showUnused(on: boolean): void;
  }
}
// Unused: the instance field (a hint), a warning spanning the final and the static field, and the
// constant, which also has an error of its own.
window.showUnused = (on) =>
  setFileDiagnostics(
    PATH,
    "java-analyzer",
    on
      ? [
          diag([0, 0], [0, 5], "hint", true),
          diag([1, 0], [2, 6], "warning", true),
          diag([3, 0], [3, 3], "error", false),
          diag([3, 0], [3, 3], "hint", true),
        ]
      : [diag([3, 0], [3, 3], "error", false)],
  );
new EditorView({
  parent: document.body,
  doc: "count\ncode\nactive\nMAX",
  extensions: [
    EditorView.editorAttributes.of({ "data-language": "Java" }),
    lspTheme,
    lspDoc.of({ doc: 1, path: PATH, language: "java", uiMode: "Java", readOnly: false }),
    semanticExtension(),
    diagnosticsExtension(),
  ],
});
