import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { TreeCursor } from "@lezer/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { PYTHON_NESTED_DECORATORS_INSPECTION as ID, PYTHON_NESTED_DECORATORS_PRODUCER } from "@/platform/inspections";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { nestedDecoratorsFindings, pythonNestedDecoratorsExtension } from "./pythonNestedDecorators";

const hoisted = vi.hoisted(() => ({ tauri: true, docPythonFacts: vi.fn() }));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => hoisted.tauri,
    commands: { ...actual.commands, docPythonFacts: hoisted.docPythonFacts },
  };
});
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));

const { docPythonFacts } = hoisted;
const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const PATH = "/p/a.py";
const DOC = 7;

const UNAFFECTED = [
  "final",
  "no_type_check",
  "overload",
  "override",
  "type_check_only",
  "singledispatchmethod",
  "field_validator",
  "model_validator",
  "validator",
  "cache_page",
  "retry",
];

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

/** Each finding as `outer -> inner`, in source order. */
function check(source: string): string[] {
  return nestedDecoratorsFindings(stateOf(source)).map(
    ({ from, to, inner }) => `${source.slice(from, to)} -> ${inner}`,
  );
}

describe("nested decorators", () => {
  it("reports an outer decorator above classmethod or staticmethod", () => {
    expect(check("@property\n@classmethod\ndef f(cls):\n    pass\n")).toEqual(["property -> classmethod"]);
    expect(check("@deco\n@staticmethod\ndef f():\n    pass\n")).toEqual(["deco -> staticmethod"]);
    expect(check("@typing.decorator\n@classmethod\ndef f(cls):\n    pass\n")).toEqual([
      "typing.decorator -> classmethod",
    ]);
    expect(check("@a.b(x)\n@staticmethod\ndef f():\n    pass\n")).toEqual(["a.b(x) -> staticmethod"]);
  });

  it("reports the expression range and the whole decorator line to remove", () => {
    const source = "@property\n@classmethod\ndef f(cls):\n    pass\n";
    expect(nestedDecoratorsFindings(stateOf(source))).toEqual([
      { from: 1, to: 9, inner: "classmethod", removeFrom: 0, removeTo: 10 },
    ]);
  });

  it("accepts builtins.classmethod and builtins.staticmethod as the inner decorator", () => {
    expect(check("@property\n@builtins.classmethod\ndef f(cls):\n    pass\n")).toEqual([
      "property -> builtins.classmethod",
    ]);
    expect(check("@property\n@builtins.staticmethod\ndef f():\n    pass\n")).toEqual([
      "property -> builtins.staticmethod",
    ]);
  });

  it("does not report outer decorators known to handle the descriptor", () => {
    for (const name of UNAFFECTED) expect(check(`@${name}\n@classmethod\ndef f(cls):\n    pass\n`)).toEqual([]);
    expect(check("@typing.overload\n@classmethod\ndef f(cls):\n    pass\n")).toEqual([]);
    expect(check('@field_validator("name")\n@classmethod\ndef f(cls):\n    pass\n')).toEqual([]);
    expect(check("@a.b.retry(3)\n@staticmethod\ndef f():\n    pass\n")).toEqual([]);
  });

  it("reports only the outermost affected decorator", () => {
    expect(check("@property\n@deco\n@classmethod\ndef f(cls):\n    pass\n")).toEqual(["property -> classmethod"]);
    expect(check("@overload\n@property\n@classmethod\ndef f(cls):\n    pass\n")).toEqual(["property -> classmethod"]);
    expect(check("@overload\n@property\n@deco\n@classmethod\ndef f(cls):\n    pass\n")).toEqual([
      "property -> classmethod",
    ]);
    expect(check("@property\n@overload\n@classmethod\ndef f(cls):\n    pass\n")).toEqual(["property -> classmethod"]);
  });

  it("skips definitions whose innermost decorator is not a plain classmethod or staticmethod", () => {
    expect(check("@property\n@classmethod()\ndef f(cls):\n    pass\n")).toEqual([]);
    expect(check("@property\n@staticmethod()\ndef f():\n    pass\n")).toEqual([]);
    expect(check("@property\n@classmethod(x)\ndef f(cls):\n    pass\n")).toEqual([]);
    expect(check("@property\n@other\ndef f():\n    pass\n")).toEqual([]);
    expect(check("@property\n@other.classmethod\ndef f(cls):\n    pass\n")).toEqual([]);
    expect(check("@property\ndef f():\n    pass\n")).toEqual([]);
    expect(check("@classmethod\ndef f(cls):\n    pass\n")).toEqual([]);
    expect(check("@property\n@classmethod\n@other\ndef f(cls):\n    pass\n")).toEqual([]);
    expect(check("@overload\n@classmethod\ndef f(cls):\n    pass\n")).toEqual([]);
  });

  it("handles comments between decorators and on decorator lines", () => {
    expect(check("@property\n# a note\n@classmethod\ndef f(cls):\n    pass\n")).toEqual(["property -> classmethod"]);
    const trailing = "@property  # c\n@classmethod\ndef f(cls):\n    pass\n";
    expect(nestedDecoratorsFindings(stateOf(trailing))).toEqual([
      { from: 1, to: 9, inner: "classmethod", removeFrom: 0, removeTo: 15 },
    ]);
    expect(check("@property\n@classmethod\n# after\ndef f(cls):\n    pass\n")).toEqual(["property -> classmethod"]);
  });

  it("reports methods inside a class and decorated classes", () => {
    const indented = "class C:\n    @property\n    @classmethod\n    def f(cls):\n        pass\n";
    expect(nestedDecoratorsFindings(stateOf(indented))).toEqual([
      {
        from: indented.indexOf("property"),
        to: indented.indexOf("property") + "property".length,
        inner: "classmethod",
        removeFrom: indented.indexOf("    @property"),
        removeTo: indented.indexOf("    @classmethod"),
      },
    ]);
    expect(check("@property\n@classmethod\nclass C:\n    pass\n")).toEqual(["property -> classmethod"]);
  });

  it("removes all lines of a decorator that spans lines", () => {
    const source = "@deco(\n    1\n)  # c\n@classmethod\ndef f(cls):\n    pass\n";
    expect(nestedDecoratorsFindings(stateOf(source))).toEqual([
      {
        from: source.indexOf("deco("),
        to: source.indexOf(")") + 1,
        inner: "classmethod",
        removeFrom: 0,
        removeTo: source.indexOf("@classmethod"),
      },
    ]);
  });

  it("skips decorated definitions with syntax errors in decorators or signature", () => {
    expect(check("@property\n@classmethod(\ndef f(cls):\n    pass\n")).toEqual([]);
    expect(check("@property\n@classmethod\ndef f(cls\n")).toEqual([]);
    expect(check("@property\n@classmethod\ndef f(: pass\n")).toEqual([]);
    expect(check("@property\n@classmethod\ndef f(cls)\n    pass\n")).toEqual([]);
    expect(check("@property\n@a[0]\n@classmethod\ndef f(cls):\n    pass\n")).toEqual([]);
    expect(check("@property\n@classmethod\ndef f(cls):\n    x = (\n")).toEqual(["property -> classmethod"]);
  });

  it("reports each problematic definition in source order", () => {
    const source = "@property\n@classmethod\ndef a(cls):\n    pass\n\n@deco\n@staticmethod\ndef b():\n    pass\n";
    expect(check(source)).toEqual(["property -> classmethod", "deco -> staticmethod"]);
  });

  it("skips a single decorated definition even when it has syntax errors", () => {
    expect(check("@classmethod(\ndef f(cls):\n    pass\n")).toEqual([]);
    expect(check("@classmethod\ndef f(cls\n")).toEqual([]);
    expect(check("@classmethod\ndef f(cls):\n    pass\n")).toEqual([]);
  });

  it("does not walk decorator or signature subtrees when no finding can be reported", () => {
    const single = stateOf("@classmethod\ndef f(cls):\n    pass\n");
    const singleTree = completedSyntaxTree(single);
    const singleIterate = vi.spyOn(TreeCursor.prototype, "iterate");
    try {
      expect(nestedDecoratorsFindings(single, singleTree)).toEqual([]);
      expect(singleIterate).not.toHaveBeenCalled();
    } finally {
      singleIterate.mockRestore();
    }

    const unaffected = stateOf("@overload\n@classmethod\ndef f(cls):\n    pass\n");
    const unaffectedTree = completedSyntaxTree(unaffected);
    const unaffectedIterate = vi.spyOn(TreeCursor.prototype, "iterate");
    try {
      expect(nestedDecoratorsFindings(unaffected, unaffectedTree)).toEqual([]);
      expect(unaffectedIterate).not.toHaveBeenCalled();
    } finally {
      unaffectedIterate.mockRestore();
    }
  });
});

describe("the inspection in the editor", () => {
  let facts: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
  const views: EditorView[] = [];
  const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const mount = (doc: string, extra: Extension[] = []) => {
    const ctx: EditorDocContext = {
      doc: DOC,
      path: PATH,
      language: "python",
      uiMode: "Python",
      readOnly: false,
      virtual: false,
    };
    const view = new EditorView({
      state: completedSyntaxState(
        EditorState.create({ doc, extensions: [python, pythonNestedDecoratorsExtension(ctx), ...extra] }),
      ),
    });
    views.push(view);
    return view;
  };

  const close = (view: EditorView) => {
    views.splice(views.indexOf(view), 1);
    view.destroy();
  };

  const setInspections = (overrides: Record<string, unknown>) => {
    const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
  };

  beforeEach(() => {
    hoisted.tauri = true;
    facts = { classes: [], suppressions: [], shadowings: [] };
    docPythonFacts.mockReset().mockImplementation(async () => ({ status: "ok" as const, data: facts }));
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    setFileDiagnostics(PATH, PYTHON_NESTED_DECORATORS_PRODUCER, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a problematic nest and removes the decorator from the quick fix and intention", async () => {
    const view = mount("@property\n@classmethod\ndef f(cls):\n    pass\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 1 }, end: { line: 0, col: 9 } },
        severity: "info",
        message:
          "This decorator will not receive the callable it may expect; the previously called decorator 'classmethod' returns a special object",
        source: "Python",
        code: ID,
      },
    ]);
    expect(inspectionsAt(PATH, view.state.doc, 3).map((i) => i.id)).toContain(ID);
    view.dispatch({ selection: { anchor: 3 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Remove decorator"]);
    const fixes = contributedQuickFixes(view, 1, 9);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.nestedDecorators:1:9",
      label: "Remove decorator",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("@classmethod\ndef f(cls):\n    pass\n");
    expect(view.state.selection.main.head).toBe(0);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("removes an indented decorator line and a multi-line decorator with its trailing comment", async () => {
    const indented = mount("class C:\n    @property\n    @classmethod\n    def f(cls):\n        pass\n");
    await reported();
    const indentedText = indented.state.doc.toString();
    const propertyAt = indentedText.indexOf("property");
    await contributedQuickFixes(indented, propertyAt, propertyAt + 8)[0]!.run();
    expect(indented.state.doc.toString()).toBe("class C:\n    @classmethod\n    def f(cls):\n        pass\n");
    expect(indented.state.selection.main.head).toBe("class C:\n".length);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    close(indented);

    const multi = mount("@deco(\n    1\n)  # c\n@classmethod\ndef f(cls):\n    pass\n");
    await reported();
    const text = multi.state.doc.toString();
    const start = text.indexOf("deco(");
    await contributedQuickFixes(multi, start, start + 6)[0]!.run();
    expect(multi.state.doc.toString()).toBe("@classmethod\ndef f(cls):\n    pass\n");
    expect(multi.state.selection.main.head).toBe(0);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("@property\n@classmethod\ndef f(cls):\n    pass\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 1, 9)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 1, 9)).toEqual([]);
  });

  it("drops decorators covered by a # noinspection comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      // Up to the end of `pass`; within() treats the suppression end as inclusive.
      suppressions: [{ ids: ["PyNestedDecorators"], range: { start: { line: 0, col: 0 }, end: { line: 4, col: 8 } } }],
    };
    mount(
      "# noinspection PyNestedDecorators\n@property\n@classmethod\ndef a(cls):\n    pass\n@deco\n@staticmethod\ndef b():\n    pass\n",
    );
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 5, col: 1 }, end: { line: 5, col: 5 } }, code: ID },
    ]);
  });

  it("leaves other diagnostics of the file untouched when it clears its own", async () => {
    const other: Diagnostic = {
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
      severity: "warning",
      message: "Other problem",
      source: "Python",
      code: "E1",
    };
    setFileDiagnostics(PATH, "Python", [other]);
    const view = mount("@property\n@classmethod\ndef f(cls):\n    pass\n");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(
      [
        "This decorator will not receive the callable it may expect; the previously called decorator 'classmethod' returns a special object",
        "Other problem",
      ].sort(),
    );
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("@property\n@classmethod\ndef f(cls):\n    pass\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 1, 9);
    expect(stale).toMatchObject({ label: "Remove decorator", quickFix: true });
    view.dispatch({ changes: { from: 1, to: 9, insert: "deco" } });
    expect(contributedQuickFixes(view, 1, 5)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("@deco\n@classmethod\ndef f(cls):\n    pass\n");
    await vi.waitFor(
      () => expect(contributedQuickFixes(view, 1, 5).map((f) => f.label)).toEqual(["Remove decorator"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 1, 5);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("@classmethod\ndef f(cls):\n    pass\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("@property\n@classmethod\ndef f(cls):\n    pass\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 1, 9)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("is inactive outside Tauri", async () => {
    hoisted.tauri = false;
    mount("@property\n@classmethod\ndef f(cls):\n    pass\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("@property\n@classmethod\ndef f(cls):\n    pass\n");
    await reported();
    view.dispatch({ changes: { from: 0, to: 0, insert: "\n" } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(500);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("installs for editable Python documents only", () => {
    const ctx = (patch: Partial<EditorDocContext> = {}): EditorDocContext => ({
      doc: DOC,
      path: PATH,
      language: "python",
      uiMode: "Python",
      readOnly: false,
      virtual: false,
      ...patch,
    });
    expect(pythonNestedDecoratorsExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonNestedDecoratorsExtension(ctx(patch))).toEqual([]);
  });
});
