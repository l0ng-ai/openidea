import { describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { setLibraryRoots, viewShown, type EditorDocContext } from "@/editor/api";
import type { Diagnostic } from "@/bindings";
import { onLocalDiagnosticsBatch } from "@/platform/localDiagnostics";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { lspDoc } from "./lsp";
import {
  diagnosticMarks,
  diagnosticsAt,
  diagnosticsExtension,
  diagnosticsFor,
  installDiagnosticsEvents,
  setFileDiagnostics,
  setFileDiagnosticsBatch,
  subscribeDiagnostics,
  toLintDiagnostics,
} from "./diagnostics";
import { openPythonCheck } from "@/platform/pythonDiagnostics";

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
  it("shows a shared ty/Ruff syntax error once and falls back to Ruff when ty clears", () => {
    const path = "/p/syntax.py";
    const syntax = d(0, 7, 8, "error", { code: "invalid-syntax" });
    const other = d(1, 7, 8, "error", { code: "invalid-syntax" });
    setFileDiagnostics(path, "ruff", [syntax, other, { ...syntax, code: "F401" }]);
    setFileDiagnostics(path, "ty", [syntax]);
    expect(diagnosticsFor(path).map((item) => [item.source, item.code])).toEqual([
      ["ruff", "invalid-syntax"],
      ["ruff", "F401"],
      ["ty", "invalid-syntax"],
    ]);
    setFileDiagnostics(path, "ty", []);
    expect(diagnosticsFor(path).map((item) => item.source)).toEqual(["ruff", "ruff", "ruff"]);
    setFileDiagnostics(path, "ruff", []);
  });

  it("keeps the parser error after a trailing dot without hiding real missing attributes", () => {
    const path = "/p/member.py";
    const check = openPythonCheck(path);
    const syntax = d(4, 26, 27, "error", { message: "Expected an identifier" });
    const empty = d(4, 11, 26, "error", { code: "missing-attribute", message: "Module `pkg` has no member ``" });
    const named = { ...empty, message: "Module `pkg` has no member `run`" };
    try {
      setFileDiagnostics(path, "syntax", [syntax]);
      setFileDiagnostics(path, "ty", [empty, named]);
      expect(diagnosticsFor(path).map((item) => item.message)).toEqual([syntax.message, named.message]);
      setFileDiagnostics(path, "syntax", []);
      expect(diagnosticsFor(path)).toHaveLength(2);
    } finally {
      check.close();
      setFileDiagnostics(path, "syntax", []);
      setFileDiagnostics(path, "ty", []);
    }
  });

  it.each(["basedpyright", "pyright", "pyrefly"])("only hides %s syntax errors at a local error", (source) => {
    const path = "/p/checks.py";
    const check = openPythonCheck(path);
    const code = source === "pyrefly" ? "parse-error" : null;
    const syntax = d(0, 7, 8, "error", { message: 'Expected ":"', code });
    const version = { ...syntax, message: "Expected expression on Python 3.9" };
    const messages = () =>
      diagnosticsFor(path)
        .filter((d) => d.source === source)
        .map((d) => d.message);
    try {
      setFileDiagnostics(path, source, [syntax, version]);
      expect(messages()).toEqual([syntax.message, version.message]);
      setFileDiagnostics(path, "syntax", [d(0, 7, 8)]);
      expect(messages()).toEqual([version.message]);
      setFileDiagnostics(path, "syntax", [d(0, 1, 2)]);
      expect(messages()).toEqual([syntax.message, version.message]);
    } finally {
      check.close();
      setFileDiagnostics(path, "syntax", []);
      setFileDiagnostics(path, source, []);
    }
  });

  it("shows one Python context error and retains unrelated lint and type reports", () => {
    const path = "/p/context.py";
    const check = openPythonCheck(path);
    const syntax = d(1, 0, 6, "error", { message: "'return' outside function" });
    const context = d(2, 4, 10, "error", { code: "invalid-syntax", message: "`await` outside an async function" });
    const wrongType = { ...context, code: "invalid-argument-type" };
    const lint = { ...context, code: "F841" };
    const shown = () => diagnosticsFor(path).map(({ source, code }) => [source, code]);
    try {
      setFileDiagnostics(path, "syntax", [syntax]);
      setFileDiagnostics(path, "ty", [{ ...syntax, code: "invalid-syntax" }, context, wrongType]);
      setFileDiagnostics(path, "ruff", [
        { ...syntax, code: "F706" },
        { ...context, code: "F704" },
        { ...context, code: "PLE1142" },
        lint,
      ]);
      expect(shown()).toEqual([
        ["syntax", null],
        ["ty", "invalid-syntax"],
        ["ty", "invalid-argument-type"],
        ["ruff", "F841"],
      ]);
      setFileDiagnostics(path, "ty", []);
      expect(shown()).toContainEqual(["ruff", "F704"]);
      setFileDiagnostics(path, "basedpyright", [{ ...syntax, message: '"return" can be used only within a function' }]);
      expect(shown()).not.toContainEqual(["basedpyright", null]);
      setFileDiagnostics(path, "syntax", []);
      expect(shown()).toContainEqual(["ruff", "F706"]);
    } finally {
      check.close();
      for (const key of ["syntax", "ruff", "ty", "basedpyright"]) setFileDiagnostics(path, key, []);
    }
  });

  it("leaves type parameter default order to Python syntax even when pyrefly marks the class name", () => {
    const path = "/p/defaults.py";
    const check = openPythonCheck(path);
    const order = d(0, 6, 7, "error", {
      code: "invalid-type-var",
      message: "Type parameter `U` without a default cannot follow type parameter `T` with a default",
    });
    const other = d(1, 6, 7, "error", { code: "invalid-type-var" });
    try {
      setFileDiagnostics(path, "syntax", [
        d(0, 17, 18, "error", { message: "Non-default type parameter follows default type parameter" }),
      ]);
      setFileDiagnostics(path, "pyrefly", [order, other]);
      expect(diagnosticsFor(path).map((item) => item.range.start)).toEqual([
        { line: 0, col: 17 },
        { line: 1, col: 6 },
      ]);
      setFileDiagnostics(path, "syntax", []);
      expect(diagnosticsFor(path)).toHaveLength(2);
    } finally {
      check.close();
      setFileDiagnostics(path, "syntax", []);
      setFileDiagnostics(path, "pyrefly", []);
    }
  });

  it("does not redraw all Python diagnostics when typing away from any reported line", () => {
    const path = "/p/unchanged.py";
    const stop = installDiagnosticsEvents();
    const check = openPythonCheck(path);
    setFileDiagnostics(path, "ty", [
      { ...d(2, 1, 4), range: { start: { line: 2, col: 1 }, end: { line: 5, col: 0 } } },
    ]);
    const listener = vi.fn();
    const off = subscribeDiagnostics(path, listener);
    try {
      check.edit(5);
      check.edit(7);
      check.finish();
      expect(listener).not.toHaveBeenCalled();
      check.edit(3);
      expect(diagnosticsFor(path)).toHaveLength(0);
      check.edit(7);
      expect(diagnosticsFor(path)).toHaveLength(1);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      off();
      check.close();
      setFileDiagnostics(path, "ty", []);
      stop();
    }
  });

  it("buffers recovery errors on later lines until Python typing settles", () => {
    const path = "/p/cascade.py";
    const stop = installDiagnosticsEvents();
    const check = openPythonCheck(path);
    const stable = d(30, 4, 5, "error", { code: "invalid-assignment" });
    const recovery = d(20, 0, 1, "error", { code: "invalid-syntax" });
    const report = (items: Diagnostic[]) => emitLocalIdeEvent({ type: "diagnostics", path, source: "ty", items });
    try {
      report([stable]);
      check.edit(10);
      report([recovery]);
      expect(diagnosticsFor(path)).toMatchObject([{ code: stable.code }]);
      report([]);
      check.edit(10);
      expect(diagnosticsFor(path)).toMatchObject([{ code: stable.code }]);
      check.finish();
      expect(diagnosticsFor(path)).toEqual([]);
      check.edit(10);
      report([recovery]);
      check.edit(10);
      check.finish();
      expect(diagnosticsFor(path)).toEqual([]);
    } finally {
      check.close();
      report([]);
      stop();
    }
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

describe("setFileDiagnosticsBatch", () => {
  it("publishes all sources of one pass with one editor and one problems notification", () => {
    const path = "/p/batch.ts";
    const editor = vi.fn();
    const local = vi.fn();
    const offEditor = subscribeDiagnostics(path, editor);
    const offLocal = onLocalDiagnosticsBatch(local);
    const first = d(0, 0, 2);
    const second = d(1, 0, 2, "warning");
    try {
      setFileDiagnosticsBatch(path, [
        { source: "first", items: [first] },
        { source: "second", items: [second] },
      ]);
      expect(editor).toHaveBeenCalledTimes(1);
      expect(editor).toHaveBeenCalledWith(undefined);
      expect(local).toHaveBeenCalledTimes(1);
      expect(local).toHaveBeenCalledWith(path, [
        { producer: "first", items: [{ ...first, server: "first" }] },
        { producer: "second", items: [{ ...second, server: "second" }] },
      ]);
      expect(diagnosticsFor(path).map((item) => [item.message, item.source])).toEqual([
        ["m0:0", "first"],
        ["m1:0", "second"],
      ]);

      editor.mockClear();
      local.mockClear();
      setFileDiagnosticsBatch(path, [
        { source: "first", items: [] },
        { source: "missing", items: [] },
      ]);
      expect(editor).toHaveBeenCalledTimes(1);
      expect(local).toHaveBeenCalledTimes(1);
      expect(local).toHaveBeenCalledWith(path, [{ producer: "first", items: [] }]);
      expect(diagnosticsFor(path).map((item) => item.source)).toEqual(["second"]);

      editor.mockClear();
      local.mockClear();
      setFileDiagnosticsBatch(path, [{ source: "missing", items: [] }]);
      expect(editor).not.toHaveBeenCalled();
      expect(local).not.toHaveBeenCalled();
    } finally {
      offEditor();
      offLocal();
      setFileDiagnostics(path, "second", []);
    }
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

describe("diagnosticMarks", () => {
  const doc = Text.of(["import java.util.List;", "let x = 1;"]);

  it("marks an unused-code warning, as IDEA does, but not an unused-code info or hint", () => {
    const lint = toLintDiagnostics(doc, [
      d(0, 7, 21, "warning", { unnecessary: true, message: "The import java.util.List is never used" }),
      d(0, 0, 6, "info", { unnecessary: true, message: "Unused import `java.util.List`" }),
      d(1, 4, 5, "hint", { unnecessary: true, message: "x is declared but never read" }),
    ]);
    expect(diagnosticMarks(lint).map((m) => [m.from, m.severity])).toEqual([[7, "warning"]]);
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

describe("java unresolved type references", () => {
  const unresolved = (over: Partial<Diagnostic> = {}): Diagnostic => ({
    ...d(1, 4, 8, "error"),
    message: "List cannot be resolved to a type",
    source: "jdtls",
    ...over,
  });

  it.each([
    { server: "jdtls", source: "Java", code: "16777218", message: "List cannot be resolved to a type" },
    {
      server: "java-analyzer",
      source: "java-analyzer",
      code: "unresolved-type",
      message: "Cannot resolve type `List`",
    },
  ])("greys only the unresolved type until $server clears the diagnostic", async (problem) => {
    const path = "/p/Example.java";
    const view = new EditorView({
      state: EditorState.create({
        doc: "class Example {\n    List values;\n    Map other;\n}",
        extensions: [lspDoc.of({ doc: 1, path, language: "java" } as EditorDocContext), diagnosticsExtension()],
      }),
      parent: document.body,
    });
    // Only `List` misses an import; `Map` resolves from the same package.
    setFileDiagnostics(path, problem.server, [unresolved(problem)]);
    await Promise.resolve();
    const marks = view.contentDOM.querySelectorAll(".cm-lintRange");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.className).toContain("cm-lsp-unresolved-type");
    expect(marks[0]!.className).toContain("cm-lintRange-error");
    // Adding the import resolves the type: a new list without the error restores the colour.
    setFileDiagnostics(path, problem.server, []);
    await Promise.resolve();
    expect(view.contentDOM.querySelector(".cm-lsp-unresolved-type")).toBeNull();
    view.destroy();
  });

  it("greys nothing while the server starts, and no other analysis but the unresolved type", async () => {
    const path = "/p/Index.java";
    const view = new EditorView({
      state: EditorState.create({
        doc: "class Example {\n    List values;\n}",
        extensions: [lspDoc.of({ doc: 1, path, language: "java" } as EditorDocContext), diagnosticsExtension()],
      }),
      parent: document.body,
    });
    // Starting up or indexing: no diagnostics published yet.
    await Promise.resolve();
    expect(view.contentDOM.querySelector(".cm-lsp-unresolved-type")).toBeNull();
    // An unused declaration (an Unnecessary hint) and an unrelated problem keep their own classes.
    setFileDiagnostics(path, "jdtls", [
      d(1, 4, 10, "hint", { unnecessary: true, message: "never used" }),
      d(0, 0, 5, "warning", { message: "problem" }),
    ]);
    await Promise.resolve();
    expect(view.contentDOM.querySelector(".cm-lsp-unresolved-type")).toBeNull();
    expect(view.contentDOM.querySelector(".cm-lsp-unnecessary")).not.toBeNull();
    view.destroy();
    setFileDiagnostics(path, "jdtls", []);
  });

  it("applies to Java documents only, and leaves unused imports to their own highlighting", async () => {
    const path = "/p/Script.py";
    const view = new EditorView({
      state: EditorState.create({
        doc: "from java.util import List\nList values",
        extensions: [lspDoc.of({ doc: 1, path, language: "python" } as EditorDocContext), diagnosticsExtension()],
      }),
      parent: document.body,
    });
    setFileDiagnostics(path, "jdtls", [unresolved()]);
    await Promise.resolve();
    expect(view.contentDOM.querySelector(".cm-lsp-unresolved-type")).toBeNull();
    view.destroy();
    // An unused import stays on the Unnecessary mark; an unresolved import is not a type reference.
    const java = "/p/Imports.java";
    const imports = new EditorView({
      state: EditorState.create({
        doc: "import java.util.Listx;\nimport java.util.List;\nclass Example {}",
        extensions: [lspDoc.of({ doc: 1, path: java, language: "java" } as EditorDocContext), diagnosticsExtension()],
      }),
      parent: document.body,
    });
    setFileDiagnostics(java, "jdtls", [
      d(0, 7, 22, "error", { message: "The import java.util.Listx cannot be resolved" }),
      d(1, 7, 21, "warning", { unnecessary: true, message: "The import java.util.List is never used" }),
    ]);
    await Promise.resolve();
    const used = imports.contentDOM.querySelector(".cm-lintRange-warning");
    expect(used?.className).toContain("cm-lsp-unnecessary");
    expect(used?.className).not.toContain("cm-lsp-unresolved-type");
    const missing = imports.contentDOM.querySelector(".cm-lintRange-error");
    expect(missing?.className).not.toContain("cm-lsp-unresolved-type");
    imports.destroy();
    setFileDiagnostics(path, "jdtls", []);
    setFileDiagnostics(java, "jdtls", []);
  });

  it("clears cached diagnostics on project switch, close, and remote loss", async () => {
    const { useProject } = await import("@/platform/project");
    const { useRemote } = await import("@/platform/remote");
    const proj = (root: string) => ({ name: root, root, trusted: true, isGit: false, settings: {} }) as never;
    const stop = installDiagnosticsEvents();
    const path = "/a/App.java";
    const notified = vi.fn();
    const unsub = subscribeDiagnostics(path, notified);
    try {
      useProject.setState({ project: proj("/a") });
      emitLocalIdeEvent({ type: "diagnostics", path, source: "java-analyzer", items: [d(0, 0, 4)] });
      expect(diagnosticsFor(path)).toHaveLength(1);

      notified.mockClear();
      useProject.setState({ project: proj("/b") });
      expect(diagnosticsFor(path)).toEqual([]);
      expect(notified).toHaveBeenCalled();

      const session = {
        host: "Ubuntu",
        root: "/b",
        os: "linux",
        target: { kind: "ssh" as const, config: "s1" },
        commands: [],
      };
      useRemote.setState({ session, lost: null });
      emitLocalIdeEvent({ type: "diagnostics", path, source: "java-analyzer", items: [d(0, 0, 4)] });
      expect(diagnosticsFor(path)).toHaveLength(1);

      useRemote.setState({ lost: session.host });
      expect(diagnosticsFor(path)).toEqual([]);
    } finally {
      unsub();
      stop();
      useProject.setState({ project: null });
      useRemote.setState({ session: null, lost: null });
    }
  });
});
