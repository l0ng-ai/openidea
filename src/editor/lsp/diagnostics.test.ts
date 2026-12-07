import { describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { setLibraryRoots, viewShown, type EditorDocContext } from "@/editor/api";
import { lspDoc } from "./lsp";
import type { Diagnostic } from "@/bindings";
import {
  diagnosticsAt,
  diagnosticsExtension,
  diagnosticsFor,
  installDiagnosticsEvents,
  setFileDiagnostics,
  subscribeDiagnostics,
  toLintDiagnostics,
} from "./diagnostics";
import { emitLocalIdeEvent } from "@/platform/ipc";

const d = (
  line: number,
  col: number,
  endCol: number,
  severity: Diagnostic["severity"] = "error",
  over: Partial<Diagnostic> = {},
): Diagnostic => ({
  range: { start: { line, col }, end: { line, col: endCol } },
  severity,
  message: `m${line}:${col}`,
  source: null,
  code: null,
  ...over,
});

describe("editor diagnostics store", () => {
  it("identifies fresh backend publications, including empty replacements, separately from local inspections", () => {
    const stop = installDiagnosticsEvents();
    const listener = vi.fn();
    const off = subscribeDiagnostics("/p/paste.java", listener);
    const items = [d(0, 0, 4)];
    setFileDiagnostics("/p/paste.java", "local", items);
    expect(listener).toHaveBeenLastCalledWith(undefined);
    emitLocalIdeEvent({ type: "diagnostics", path: "/p/paste.java", source: "jdtls", items });
    expect(listener).toHaveBeenLastCalledWith({ source: "jdtls", items });
    emitLocalIdeEvent({ type: "diagnostics", path: "/p/paste.java", source: "other-server", items: [] });
    expect(listener).toHaveBeenLastCalledWith({ source: "other-server", items: [] });
    off();
    stop();
  });
  it("keeps one list per source and notifies subscribers of the path", () => {
    let calls = 0;
    const off = subscribeDiagnostics("/p/x.rs", () => calls++);
    setFileDiagnostics("/p/x.rs", "rust-analyzer", [d(0, 0, 1)]);
    setFileDiagnostics("/p/x.rs", "cargo", [d(1, 0, 1, "warning")]);
    expect(diagnosticsFor("/p/x.rs").map((x) => x.source)).toEqual(["rust-analyzer", "cargo"]);
    setFileDiagnostics("/p/x.rs", "rust-analyzer", []);
    expect(diagnosticsFor("/p/x.rs").map((x) => x.source)).toEqual(["cargo"]);
    setFileDiagnostics("/p/other.rs", "cargo", [d(0, 0, 1)]);
    expect(calls).toBe(3);
    // Clearing an unknown source is a no-op.
    setFileDiagnostics("/p/x.rs", "unknown", []);
    expect(calls).toBe(3);
    off();
  });
  it("keeps no diagnostics for library sources", () => {
    const dispose = setLibraryRoots("test", ["/sdk"]);
    const stop = installDiagnosticsEvents();
    emitLocalIdeEvent({
      type: "diagnostics",
      path: "/sdk/Swift.String.swiftinterface",
      source: "sk",
      items: [d(0, 0, 1)],
    });
    setFileDiagnostics("/sdk/Swift.String.swiftinterface", "local", [d(1, 0, 1)]);
    expect(diagnosticsFor("/sdk/Swift.String.swiftinterface")).toEqual([]);
    stop();
    dispose();
  });
});

describe("toLintDiagnostics", () => {
  const doc = Text.of(["fn main() {", "  let x = 1;", "}"]);

  it("converts ranges, sorts and adds mark classes", () => {
    const out = toLintDiagnostics(doc, [
      d(1, 6, 7, "warning", { unnecessary: true, source: "rustc", code: "unused" }),
      d(0, 3, 7, "error", { deprecated: true }),
    ]);
    expect(out).toEqual([
      {
        from: 3,
        to: 7,
        problem: d(0, 3, 7, "error", { deprecated: true }),
        severity: "error",
        message: "m0:3",
        source: undefined,
        markClass: "cm-lsp-deprecated",
      },
      {
        from: 18,
        to: 19,
        problem: d(1, 6, 7, "warning", { unnecessary: true, source: "rustc", code: "unused" }),
        severity: "warning",
        message: "m1:6",
        source: "rustc unused",
        markClass: "cm-lsp-unnecessary",
      },
    ]);
  });

  it("widens empty ranges to one character", () => {
    expect(toLintDiagnostics(doc, [d(0, 2, 2)])[0]).toMatchObject({ from: 2, to: 3 });
    // At a line end the previous character is used.
    expect(toLintDiagnostics(doc, [d(2, 1, 1)])[0]).toMatchObject({ from: doc.length - 1, to: doc.length });
  });
});

describe("editor diagnostics in a view", () => {
  it("marks a problem that has no text to underline", async () => {
    const path = "/p/eof.php";
    const view = new EditorView({
      state: EditorState.create({
        doc: "<?php\n\n$a = 1\n$b = 2;\n",
        extensions: [lspDoc.of({ doc: 1, path } as EditorDocContext), diagnosticsExtension()],
      }),
      parent: document.body,
    });
    const lineBreak = { range: { start: { line: 2, col: 6 }, end: { line: 3, col: 0 } } };
    setFileDiagnostics(path, "intelephense", [d(1, 0, 0, "warning"), d(2, 6, 6, "error", lineBreak), d(4, 0, 0)]);
    await Promise.resolve();
    const marks = [...view.contentDOM.querySelectorAll(".cm-lintPoint")].map((el) => el.className);
    expect(marks).toEqual([
      "cm-lintPoint cm-lintPoint-warning",
      "cm-lintPoint cm-lintPoint-error",
      "cm-lintPoint cm-lintPoint-error",
    ]);
    // The mark is drawn like the underline of a range of the same severity.
    const style = (selector: string) =>
      [...document.styleSheets]
        .flatMap((sheet) => [...sheet.cssRules])
        .filter((rule) => rule instanceof CSSStyleRule)
        .findLast((rule) => rule.selectorText.endsWith(selector))?.style;
    expect(style(".cm-lintPoint:after")?.display).toBe("inline-block");
    for (const severity of ["error", "warning", "info"])
      expect(style(`.cm-lintPoint-${severity}:after`)?.cssText).toBe(style(`.cm-lintRange-${severity}`)?.cssText);
    expect(style(".cm-lintPoint-hint:after")?.display).toBe("none");
    view.destroy();
    setFileDiagnostics(path, "intelephense", []);
  });

  it("skips a hidden view and catches up when it is shown again", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "let x = 1;",
        extensions: [lspDoc.of({ doc: 1, path: "/p/hidden.rs" } as EditorDocContext), diagnosticsExtension()],
      }),
      parent: document.body,
    });
    view.dom.remove();
    setFileDiagnostics("/p/hidden.rs", "rust-analyzer", [d(0, 4, 5)]);
    await Promise.resolve();
    expect(diagnosticsAt(view, 4)).toHaveLength(0);
    document.body.appendChild(view.dom);
    view.dispatch({ effects: viewShown.of(null) });
    await Promise.resolve();
    expect(diagnosticsAt(view, 4)).toHaveLength(1);
    view.destroy();
    setFileDiagnostics("/p/hidden.rs", "rust-analyzer", []);
  });

  it("keeps a list where its text moved when another source updates", async () => {
    const path = "/p/moved.php";
    const view = new EditorView({
      state: EditorState.create({
        doc: "<?php\n$a = 1;",
        extensions: [lspDoc.of({ doc: 1, path } as EditorDocContext), diagnosticsExtension()],
      }),
      parent: document.body,
    });
    // A checker of the saved file reports `$a` on line 1.
    setFileDiagnostics(path, "phpstan", [d(1, 0, 2)]);
    await Promise.resolve();
    view.dispatch({ changes: { from: 6, insert: "// new\n" } });
    // Another source updating places phpstan's item through the edit, not on the comment.
    setFileDiagnostics(path, "intelephense", [d(0, 0, 1, "warning")]);
    await Promise.resolve();
    const placed = diagnosticsAt(view, 13).filter((p) => p.diagnostic.problem?.source === "phpstan");
    expect(placed.map((p) => [p.from, p.to])).toEqual([[13, 15]]);
    expect(diagnosticsAt(view, 6).filter((p) => p.diagnostic.problem?.source === "phpstan")).toEqual([]);
    // A new list of the same source is read against the text it arrived for.
    setFileDiagnostics(path, "phpstan", [d(2, 0, 2)]);
    await Promise.resolve();
    expect(
      diagnosticsAt(view, 13)
        .filter((p) => p.diagnostic.problem?.source === "phpstan")
        .map((p) => [p.from, p.to]),
    ).toEqual([[13, 15]]);
    view.destroy();
    setFileDiagnostics(path, "phpstan", []);
    setFileDiagnostics(path, "intelephense", []);
  });

  it("fills a warning's background mark to the full row height", async () => {
    const path = "/p/warn.ts";
    const view = new EditorView({
      state: EditorState.create({
        doc: "const x = 1;",
        extensions: [lspDoc.of({ doc: 1, path } as EditorDocContext), diagnosticsExtension()],
      }),
      parent: document.body,
    });
    setFileDiagnostics(path, "eslint", [d(0, 6, 7, "warning")]);
    await Promise.resolve();
    const warning = view.contentDOM.querySelector(".cm-lintRange-warning");
    expect(warning).not.toBeNull();
    // The fill needs a paint box as tall as the row: jsdom re-serializes the calc, same value.
    expect(getComputedStyle(warning as Element).paddingBlock).toBe("calc(0.5 * (1lh - 1em))");
    view.destroy();
    setFileDiagnostics(path, "eslint", []);
  });
});
