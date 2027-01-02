import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  PYTHON_DECORATOR_OUTSIDE_CLASS_INSPECTION as ID,
  PYTHON_DECORATOR_OUTSIDE_CLASS_PRODUCER,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { decoratorOutsideClassFindings, pythonDecoratorOutsideClassExtension } from "./pythonDecoratorOutsideClass";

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

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

const decorators = (source: string) => decoratorOutsideClassFindings(stateOf(source)).map((f) => f.decorator);

describe("decorator outside class", () => {
  it("reports @classmethod and @staticmethod on module-level functions", () => {
    expect(decorators("@classmethod\ndef f(cls):\n    pass\n")).toEqual(["@classmethod"]);
    expect(decorators("@staticmethod\ndef f():\n    pass\n")).toEqual(["@staticmethod"]);
    expect(decorators("@classmethod\nasync def f(cls):\n    pass\n")).toEqual(["@classmethod"]);
    expect(decorators("@staticmethod\nasync def f():\n    pass\n")).toEqual(["@staticmethod"]);
  });

  it("reports decorators on functions inside module-level if, try and with", () => {
    expect(decorators("if True:\n    @classmethod\n    def f(cls):\n        pass\n")).toEqual(["@classmethod"]);
    expect(decorators("try:\n    @staticmethod\n    def f():\n        pass\nexcept Exception:\n    pass\n")).toEqual([
      "@staticmethod",
    ]);
    expect(decorators("with open('x') as fh:\n    @classmethod\n    def f(cls):\n        pass\n")).toEqual([
      "@classmethod",
    ]);
  });

  it("reports decorators on functions nested in a function or method", () => {
    expect(decorators("def outer():\n    @classmethod\n    def inner(cls):\n        pass\n")).toEqual(["@classmethod"]);
    expect(
      decorators("class C:\n    def m(self):\n        @staticmethod\n        def inner():\n            pass\n"),
    ).toEqual(["@staticmethod"]);
  });

  it("does not report methods in a class body, class-level if/try, or nested classes", () => {
    expect(decorators("class C:\n    @classmethod\n    def f(cls):\n        pass\n")).toEqual([]);
    expect(decorators("class C:\n    if True:\n        @classmethod\n        def f(cls):\n            pass\n")).toEqual(
      [],
    );
    expect(
      decorators(
        "class C:\n    try:\n        @staticmethod\n        def f():\n" +
          "            pass\n    except Exception:\n        pass\n",
      ),
    ).toEqual([]);
    expect(
      decorators("def outer():\n    class C:\n        @classmethod\n        def f(cls):\n            pass\n"),
    ).toEqual([]);
  });

  it("reports both class-specific decorators when both are on one function", () => {
    expect(decorators("@classmethod\n@staticmethod\ndef f():\n    pass\n")).toEqual(["@classmethod", "@staticmethod"]);
  });

  it("matches only the exact decorator text", () => {
    for (const decorator of [
      "@classmethod()",
      "@staticmethod()",
      "@builtins.classmethod",
      "@builtins.staticmethod",
      "@cm",
      "@classmethod(cls)",
      "@ classmethod",
      "@classmethod  # note",
      "@staticmethod  # note",
    ])
      expect(decorators(`${decorator}\ndef f(cls):\n    pass\n`)).toEqual([]);
  });

  it("reports a decorator with a comment on another line before the definition", () => {
    expect(decorators("@classmethod\n# note\ndef f(cls):\n    pass\n")).toEqual(["@classmethod"]);
  });

  it("reports the decorator range and the whole-line removal range", () => {
    const source = "@staticmethod\ndef f():\n    pass\n";
    expect(decoratorOutsideClassFindings(stateOf(source))).toEqual([
      { from: 0, to: 13, decorator: "@staticmethod", removal: { from: 0, to: 14 } },
    ]);
    const indented = "def outer():\n    @classmethod\n    def inner(cls):\n        pass\n";
    const at = indented.indexOf("    @classmethod");
    expect(decoratorOutsideClassFindings(stateOf(indented))).toEqual([
      {
        from: at + 4,
        to: at + 16,
        decorator: "@classmethod",
        removal: { from: at, to: at + "    @classmethod\n".length },
      },
    ]);
  });

  it("offers no removal range when the decorator is not alone on its line", () => {
    const source = "@classmethod def f(cls):\n    pass\n";
    const findings = decoratorOutsideClassFindings(stateOf(source));
    expect(findings.every((f) => f.removal === null)).toBe(true);
  });

  it("skips functions with syntax errors in the signature", () => {
    expect(decorators("@classmethod\ndef f(cls\n")).toEqual([]);
    expect(decorators("@classmethod\ndef f(: pass\n")).toEqual([]);
    expect(decorators("@classmethod\ndef f(cls)\n    pass\n")).toEqual([]);
  });

  it("ignores decorated classes", () => {
    expect(decorators("@classmethod\nclass C:\n    pass\n")).toEqual([]);
  });

  it("reports each problematic function in source order", () => {
    const source = "@classmethod\ndef a(cls):\n    pass\n\n@staticmethod\ndef b():\n    pass\n";
    expect(decorators(source)).toEqual(["@classmethod", "@staticmethod"]);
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
        EditorState.create({ doc, extensions: [python, pythonDecoratorOutsideClassExtension(ctx), ...extra] }),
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
    setFileDiagnostics(PATH, PYTHON_DECORATOR_OUTSIDE_CLASS_PRODUCER, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a decorator outside a class and removes it from the quick fix and intention", async () => {
    const view = mount("@classmethod\ndef f(cls):\n    pass\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 12 } },
        severity: "warning",
        message: "Decorator @classmethod on a method outside the class",
        source: "Python",
        code: ID,
      },
    ]);
    expect(inspectionsAt(PATH, view.state.doc, 3).map((i) => i.id)).toContain(ID);
    view.dispatch({ selection: { anchor: 3 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Remove decorator"]);
    const fixes = contributedQuickFixes(view, 0, 12);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.decoratorOutsideClass:0:12",
      label: "Remove decorator",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("def f(cls):\n    pass\n");
    expect(view.state.selection.main.head).toBe(0);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("removes an indented decorator line without removing a comment attached to the function", async () => {
    const source = "def outer():\n    @staticmethod\n    # keep\n    def inner():\n        pass\n";
    const view = mount(source);
    await reported();
    const lineStart = source.indexOf("    @staticmethod");
    const at = source.indexOf("@staticmethod");
    const fixes = contributedQuickFixes(view, at, at + 13);
    expect(fixes).toHaveLength(1);
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("def outer():\n    # keep\n    def inner():\n        pass\n");
    expect(view.state.selection.main.head).toBe(lineStart);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer the fix when the decorator is not alone on its line", async () => {
    const view = mount("@classmethod def f(cls):\n    pass\n");
    await wait(50);
    view.dispatch({ selection: { anchor: 3 } });
    expect(contributedQuickFixes(view, 0, 12)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("@classmethod\ndef f(cls):\n    pass\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 0, 12)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 12)).toEqual([]);
  });

  it("drops decorators covered by a # noinspection PyDecorator comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      // Up to the end of `pass`; within() treats the suppression end as inclusive.
      suppressions: [{ ids: ["PyDecorator"], range: { start: { line: 0, col: 0 }, end: { line: 3, col: 8 } } }],
    };
    mount("# noinspection PyDecorator\n@classmethod\ndef a(cls):\n    pass\n@staticmethod\ndef b():\n    pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 4, col: 0 }, end: { line: 4, col: 13 } }, code: ID },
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
    const view = mount("@classmethod\ndef f(cls):\n    pass\n");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Decorator @classmethod on a method outside the class", "Other problem"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("@classmethod\ndef f(cls):\n    pass\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 12);
    expect(stale).toMatchObject({ label: "Remove decorator", quickFix: true });
    view.dispatch({ changes: { from: 1, to: 12, insert: "staticmethod" } });
    expect(contributedQuickFixes(view, 0, 12)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("@staticmethod\ndef f(cls):\n    pass\n");
    await vi.waitFor(
      () => expect(contributedQuickFixes(view, 0, 13).map((f) => f.label)).toEqual(["Remove decorator"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 0, 13);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("def f(cls):\n    pass\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("@classmethod\ndef f(cls):\n    pass\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 0, 12)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("is inactive outside Tauri", async () => {
    hoisted.tauri = false;
    mount("@classmethod\ndef f(cls):\n    pass\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("@classmethod\ndef f(cls):\n    pass\n");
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
    expect(pythonDecoratorOutsideClassExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonDecoratorOutsideClassExtension(ctx(patch))).toEqual([]);
  });
});
