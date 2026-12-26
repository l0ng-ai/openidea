import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  PYTHON_COMPARISON_WITH_NONE_INSPECTION as ID,
  PYTHON_COMPARISON_WITH_NONE_PRODUCER,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { comparisonWithNoneFindings, pythonComparisonWithNoneExtension } from "./pythonComparisonWithNone";

const { docPythonFacts } = vi.hoisted(() => ({ docPythonFacts: vi.fn() }));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, docPythonFacts },
  };
});
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const PATH = "/p/a.py";
const DOC = 7;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

const replacement = (operator: "==" | "!=") => (operator === "==" ? " is " : " is not ");

it("leaves comparisons alone that may build a query or a mask", () => {
  for (const source of [
    "q = User.email == None",
    "session.query(User).filter(user.email == None)",
    "select(t).where((t.c.email == None) | other)",
    "q = users.c.email != None",
    "rows = df[df.a == None]",
    "mask = (df.a == None) & (df.b != None)",
    "mask = ~(a == None)",
  ])
    expect(check(source), source).toEqual([]);
  for (const source of [
    "if user.email == None: pass",
    "ok = a[0] == None",
    "ok = CONFIG.x == None",
    "x = (a == None) and b",
  ])
    expect(check(source), source).toHaveLength(1);
});

/** Each finding as `comparison -> rewritten comparison`, in source order. */
function check(source: string): string[] {
  return comparisonWithNoneFindings(stateOf(source)).map(({ from, to, operator, leftEnd, rightFrom }) => {
    const changed = source.slice(from, leftEnd) + replacement(operator) + source.slice(rightFrom, to);
    return `${source.slice(from, to)} -> ${changed}`;
  });
}

describe("comparison with None", () => {
  it.each([
    ["x == None", "x == None -> x is None"],
    ["x != None", "x != None -> x is not None"],
    ["x==None", "x==None -> x is None"],
    ["obj.attr == None", "obj.attr == None -> obj.attr is None"],
    ["f() != None", "f() != None -> f() is not None"],
    ["(x) == None", "(x) == None -> (x) is None"],
    ["if x == None:\n    pass\n", "x == None -> x is None"],
    ["assert x != None\n", "x != None -> x is not None"],
  ])("rewrites %s to use is", (source, expected) => {
    expect(check(source)).toEqual([expected]);
  });

  it("reports the whole binary expression with its operator and operand positions", () => {
    expect(comparisonWithNoneFindings(stateOf("x == None"))).toEqual([
      { from: 0, to: 9, operator: "==", leftEnd: 1, rightFrom: 5 },
    ]);
    expect(comparisonWithNoneFindings(stateOf("x != None"))).toEqual([
      { from: 0, to: 9, operator: "!=", leftEnd: 1, rightFrom: 5 },
    ]);
    expect(comparisonWithNoneFindings(stateOf("if x == None:\n    pass\n"))).toEqual([
      { from: 3, to: 12, operator: "==", leftEnd: 4, rightFrom: 8 },
    ]);
  });

  it("checks only the right operand", () => {
    expect(check("None == x")).toEqual([]);
    expect(check("None != x")).toEqual([]);
  });

  it("reports a chain on the binary expression that ends in None", () => {
    expect(comparisonWithNoneFindings(stateOf("a == b == None"))).toEqual([
      { from: 0, to: 14, operator: "==", leftEnd: 6, rightFrom: 10 },
    ]);
    expect(check("a == b == None")).toEqual(["a == b == None -> a == b is None"]);
    expect(check("a != b != None")).toEqual(["a != b != None -> a != b is not None"]);
    expect(check("a == None == b")).toEqual(["a == None -> a is None"]);
    expect(check("a == b == c == None")).toEqual(["a == b == c == None -> a == b == c is None"]);
  });

  it.each([
    ["an identity comparison", "x is None"],
    ["a negated identity comparison", "x is not None"],
    ["a string that reads None", 'x == "None"'],
    ["a name", "x == NoneType"],
    ["a lowercase name", "x == none"],
    ["an attribute", "x == obj.none"],
    ["a call", "x == f()"],
    ["an arithmetic right operand", "x == None + 1"],
    ["a number", "x == 0"],
    ["another variable", "x == y"],
    ["a parenthesized None", "x == (None)"],
    ["a negated parenthesized None", "x != (None)"],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("skips comments and comparisons spanning lines or backslashes", () => {
    expect(check("(x  # c\n) == None")).toEqual([]);
    expect(check("(x ==  # c\n None)")).toEqual([]);
    expect(check("(x ==\n None)")).toEqual([]);
    expect(check("x == \\\n    None")).toEqual([]);
    expect(check("x != \\\r\n    None")).toEqual([]);
  });

  it.each([
    ["a missing right operand", "x == "],
    ["a missing operand for !=", "x !="],
    ["an incomplete arithmetic right operand", "x == None +"],
    ["an unclosed parenthesis", "x == (None"],
    ["a missing left operand", "== None"],
  ])("skips incomplete code with %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });
});

describe("the inspection in the editor", () => {
  let facts: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
  const views: EditorView[] = [];
  const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 3000 });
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
        EditorState.create({ doc, extensions: [python, pythonComparisonWithNoneExtension(ctx), ...extra] }),
      ),
    });
    views.push(view);
    return view;
  };

  const setInspections = (overrides: Record<string, unknown>) => {
    const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
  };

  beforeEach(() => {
    facts = { classes: [], suppressions: [], shadowings: [] };
    docPythonFacts.mockReset().mockImplementation(async () => ({ status: "ok" as const, data: facts }));
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    setFileDiagnostics(PATH, PYTHON_COMPARISON_WITH_NONE_PRODUCER, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a comparison and replaces equality from the quick fix", async () => {
    const view = mount("if x == None:\n    pass\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 3 }, end: { line: 0, col: 12 } },
        severity: "info",
        message: "Comparison with None performed with equality operators",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 5 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Replace equality"]);
    const fixes = contributedQuickFixes(view, 3, 12);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.comparisonWithNone:3:12",
      label: "Replace equality",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("if x is None:\n    pass\n");
    expect(view.state.selection.main.head).toBe(5);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("replaces != with is not and puts the caret at the operator", async () => {
    const view = mount("x != None\n");
    await reported();
    const [fix] = contributedQuickFixes(view, 0, 9);
    await fix!.run();
    expect(view.state.doc.toString()).toBe("x is not None\n");
    expect(view.state.selection.main.head).toBe(2);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("if x == None: pass");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 3, 12)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 3, 12)).toEqual([]);
  });

  it("drops comparisons covered by a # noinspection comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      suppressions: [
        { ids: ["PyComparisonWithNone"], range: { start: { line: 0, col: 0 }, end: { line: 2, col: 0 } } },
      ],
    };
    mount("# noinspection PyComparisonWithNone\nif x == None: pass\nif y != None: pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 2, col: 3 }, end: { line: 2, col: 12 } }, code: ID },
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
    const view = mount("x == None");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Comparison with None performed with equality operators", "Other problem"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("x == None\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 9);
    expect(stale).toMatchObject({ label: "Replace equality", quickFix: true });
    view.dispatch({ changes: { from: 0, to: 1, insert: "y" } });
    expect(contributedQuickFixes(view, 0, 9)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("y == None\n");
    await vi.waitFor(
      () => expect(contributedQuickFixes(view, 0, 9).map((f) => f.label)).toEqual(["Replace equality"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 0, 9);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("y is None\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("x == None\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 0, 9)).toEqual([]);
    view.dispatch({ selection: { anchor: 2 } });
    expect(contributedIntentions(view)).toEqual([]);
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
    expect(pythonComparisonWithNoneExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonComparisonWithNoneExtension(ctx(patch))).toEqual([]);
  });
});
