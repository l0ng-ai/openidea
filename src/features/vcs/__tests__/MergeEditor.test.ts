import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forEachDiagnostic } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, TextEdit } from "@/bindings";
import { scrollbarMarks } from "@/editor/api";
import { commands } from "@/platform/ipc";
import { setInvokeRoute } from "@/platform/tauriCore";
import { optimizeSnapshotImports } from "@/editor/lsp/actions";
import { formatAsFile, snapshotImports } from "@/editor/lsp/format";
import { mergeResultDiagnostics } from "../MergeEditor";
import { mergeImports } from "../mergeJavaImports";
import { mergeField, startMerge } from "../mergeModel";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const err = (kind: "unavailable" | "cancelled", message: string) =>
  Promise.resolve({ status: "error" as const, error: { kind, message, data: null } });
const at = (line: number, col: number) => ({ line, col });

function diag(
  line: number,
  startCol: number,
  endCol: number,
  message: string,
  severity: Diagnostic["severity"] = "error",
): Diagnostic {
  return {
    range: { start: at(line, startCol), end: at(line, endCol) },
    severity,
    message,
    source: "jdtls",
    server: "jdtls",
    code: null,
  };
}

function collectDiagnostics(view: EditorView) {
  const out: Array<{ from: number; to: number; severity: string; message: string }> = [];
  forEachDiagnostic(view.state, (d, from, to) => {
    out.push({ from, to, severity: d.severity, message: d.message });
  });
  return out;
}

describe("Optimize Imports in a Java merge result (#10879)", () => {
  beforeEach(() => setInvokeRoute(() => null));
  afterEach(() => {
    setInvokeRoute(null);
    vi.restoreAllMocks();
  });

  const resultView = (doc: string, java = true) =>
    new EditorView({
      state: EditorState.create({
        doc,
        extensions: [formatAsFile.of("/p/App.java"), mergeField, snapshotImports.of(mergeImports(java))],
      }),
    });

  it("keeps the server out, sorts and says why while a conflict is open", async () => {
    const file = (x: string) => `import b.B;\nimport a.A;\nclass App { int x = ${x}; }\n`;
    const start = startMerge(file("1"), file("0"), file("2"));
    const view = resultView(start.text);
    view.setState(
      EditorState.create({
        doc: start.text,
        extensions: [
          formatAsFile.of("/p/App.java"),
          mergeField.init(() => start.changes),
          snapshotImports.of(mergeImports(true)),
        ],
      }),
    );
    const request = vi.spyOn(commands, "lspSourceActionText");
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(request).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toMatch(/^import a\.A;\nimport b\.B;\nclass App/);
    view.destroy();
  });

  it("deduplicates Java imports when the language server returns no edits", async () => {
    const doc = [
      "package app;",
      "import java.util.List;",
      "import java.util.Map;",
      "import java.util.List;",
      "class App { broken( }",
      "",
    ].join("\n");
    vi.spyOn(commands, "lspSourceActionText").mockImplementation(() => ok<TextEdit[]>([]));
    const view = resultView(doc);
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(view.state.doc.toString()).toBe(
      ["package app;", "import java.util.List;", "import java.util.Map;", "class App { broken( }", ""].join("\n"),
    );
    view.destroy();
  });

  it("deduplicates Java imports even when no language server is available", async () => {
    const doc = ["package app;", "import a.A;", "import a.A;", "class App {}", ""].join("\n");
    vi.spyOn(commands, "lspSourceActionText").mockImplementation(() => err("unavailable", "No language server"));
    const view = resultView(doc);
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(view.state.doc.toString()).toBe(["package app;", "import a.A;", "class App {}", ""].join("\n"));
    view.destroy();
  });

  it("runs the server's organize imports and cleans up any duplicates left behind", async () => {
    const doc = ["import b.B;", "import a.A;", "import b.B;", "class App {}", ""].join("\n");
    vi.spyOn(commands, "lspSourceActionText").mockImplementation(() =>
      ok<TextEdit[]>([
        {
          range: { start: at(0, 0), end: at(3, 0) },
          new_text: "import a.A;\nimport b.B;\nimport b.B;\n",
        },
      ]),
    );
    const view = resultView(doc);
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(view.state.doc.toString()).toBe(["import a.A;", "import b.B;", "class App {}", ""].join("\n"));
    view.destroy();
  });

  it("leaves duplicates alone where no clean-up is registered", async () => {
    const doc = ["import a.A;", "import a.A;", "class App {}", ""].join("\n");
    vi.spyOn(commands, "lspSourceActionText").mockImplementation(() => ok<TextEdit[]>([]));
    const view = resultView(doc, false);
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(view.state.doc.toString()).toBe(doc);
    view.destroy();
  });
});

describe("mergeResultDiagnostics (#10879)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setInvokeRoute(() => null);
  });
  afterEach(() => {
    vi.useRealTimers();
    setInvokeRoute(null);
    vi.restoreAllMocks();
  });

  it("pulls snapshot diagnostics after debounce and updates lint diagnostics and scrollbar marks", async () => {
    const doc = "class App {\n  Unknown x;\n}\n";
    const snap = vi
      .spyOn(commands, "lspSnapshotDiagnostics")
      .mockImplementation(() => ok([diag(1, 2, 9, "Unknown cannot be resolved to a type")]));
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: [mergeResultDiagnostics("/p/App.java", true, 50)] }),
    });

    expect(snap).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);

    expect(snap).toHaveBeenCalledWith("/p/App.java", doc, expect.anything());
    expect(collectDiagnostics(view)).toEqual([
      { from: 14, to: 21, severity: "error", message: "Unknown cannot be resolved to a type" },
    ]);
    expect(view.state.facet(scrollbarMarks)).toEqual([
      expect.objectContaining({ from: 14, to: 21, color: "var(--danger)" }),
    ]);
    view.destroy();
  });

  it("re-fetches diagnostics on edit and clears them once the error is fixed", async () => {
    const snap = vi
      .spyOn(commands, "lspSnapshotDiagnostics")
      .mockImplementationOnce(() => ok([diag(0, 0, 5, "Syntax error")]))
      .mockImplementationOnce(() => ok([]));
    const view = new EditorView({
      state: EditorState.create({ doc: "bad()\n", extensions: [mergeResultDiagnostics("/p/App.java", true, 50)] }),
    });

    await vi.advanceTimersByTimeAsync(50);
    expect(collectDiagnostics(view)).toHaveLength(1);

    view.dispatch({ changes: { from: 0, to: 5, insert: "class App {}" } });
    await vi.advanceTimersByTimeAsync(50);
    expect(snap).toHaveBeenCalledTimes(2);
    expect(collectDiagnostics(view)).toEqual([]);
    expect(view.state.facet(scrollbarMarks)).toEqual([]);
    view.destroy();
  });

  it("cancels in-flight snapshot diagnostics on edit or destroy and drops stale results", async () => {
    let resolveFirst!: (value: { status: "ok"; data: Diagnostic[] }) => void;
    vi.spyOn(commands, "lspSnapshotDiagnostics")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(() => ok([]));
    const cancel = vi.spyOn(commands, "cancelRequest").mockImplementation(() => Promise.resolve());

    const view = new EditorView({
      state: EditorState.create({ doc: "bad()\n", extensions: [mergeResultDiagnostics("/p/App.java", true, 50)] }),
    });
    await vi.advanceTimersByTimeAsync(50);

    // Edit while the first request is still in flight.
    view.dispatch({ changes: { from: 0, to: 5, insert: "good()" } });
    expect(cancel).toHaveBeenCalledTimes(1);

    // Resolving the stale first request must not apply its diagnostics.
    resolveFirst({ status: "ok", data: [diag(0, 0, 5, "Stale error")] });
    await Promise.resolve();
    expect(collectDiagnostics(view)).toEqual([]);

    await vi.advanceTimersByTimeAsync(50);
    expect(collectDiagnostics(view)).toEqual([]);
    view.destroy();
  });

  it("fails silently when no language server is available", async () => {
    vi.spyOn(commands, "lspSnapshotDiagnostics").mockImplementation(() => err("unavailable", "No language server"));
    const view = new EditorView({
      state: EditorState.create({
        doc: "class App {}\n",
        extensions: [mergeResultDiagnostics("/p/App.java", true, 50)],
      }),
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(collectDiagnostics(view)).toEqual([]);
    view.destroy();
  });
});
