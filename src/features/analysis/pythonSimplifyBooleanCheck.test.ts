import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { pythonSimplifyBooleanCheckExtension, simplifyBooleanCheckFindings } from "./pythonSimplifyBooleanCheck";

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
const ID = "builtin:python-simplify-boolean-check";
const OPTION = "ignoreComparisonToZero";

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

/** Each finding as `source -> replacement`, in source order. */
function check(source: string, ignoreComparisonToZero = true): string[] {
  return simplifyBooleanCheckFindings(stateOf(source), ignoreComparisonToZero).map(
    ({ from, to, replacement }) => `${source.slice(from, to)} -> ${replacement}`,
  );
}

describe("redundant boolean comparisons", () => {
  it.each([
    ["x == True", "x"],
    ["x == False", "not x"],
    ["x != True", "not x"],
    ["x != False", "x"],
    ["True == x", "x"],
    ["False == x", "not x"],
    ["True != x", "not x"],
    ["False != x", "x"],
    ["x == []", "not x"],
    ["x != []", "x"],
    ["[] == x", "not x"],
    ["[] != x", "x"],
  ])("simplifies %s to %s", (comparison, replacement) => {
    expect(check(`if ${comparison}: pass`)).toEqual([`${comparison} -> ${replacement}`]);
  });

  it("reports the whole comparison with its replacement range", () => {
    const source = "if x == True:\n    pass\n";
    expect(simplifyBooleanCheckFindings(stateOf(source))).toEqual([{ from: 3, to: 12, replacement: "x" }]);
  });

  it("reports comparisons to zero only when the option is off", () => {
    expect(check("if x == 0: pass")).toEqual([]);
    expect(check("if 0 == x: pass")).toEqual([]);
    expect(check("if x != 0: pass")).toEqual([]);
    expect(check("if x == 0: pass", false)).toEqual(["x == 0 -> not x"]);
    expect(check("if 0 == x: pass", false)).toEqual(["0 == x -> not x"]);
    expect(check("if x != 0: pass", false)).toEqual(["x != 0 -> x"]);
  });

  it("checks if, elif and while conditions, including nested statements", () => {
    expect(check("if a:\n    pass\nelif b == True:\n    pass\nelse:\n    pass")).toEqual(["b == True -> b"]);
    expect(check("while x != False:\n    pass\nelse:\n    pass")).toEqual(["x != False -> x"]);
    expect(check("if a:\n    if b == True:\n        pass\n")).toEqual(["b == True -> b"]);
    expect(check("if x == True: y = 1")).toEqual(["x == True -> x"]);
  });

  it("finds comparisons inside and, or, not and parentheses", () => {
    expect(check("if a and b == True: pass")).toEqual(["b == True -> b"]);
    expect(check("if a or b == False: pass")).toEqual(["b == False -> not b"]);
    expect(check("if a and b == True or c != False: pass")).toEqual(["b == True -> b", "c != False -> c"]);
    expect(check("if not (a == True): pass")).toEqual(["a == True -> a"]);
    expect(check("if (a == True) and (b != False): pass")).toEqual(["a == True -> a", "b != False -> b"]);
    expect(check("if not (a and (b == False)): pass")).toEqual(["b == False -> not b"]);
  });

  it.each([
    ["if(x)==False: pass", "if not (x): pass"],
    ["if[]!=x: pass", "if x: pass"],
    ["while(x)!=True: pass", "while not (x): pass"],
    ["if a and(b)==False: pass", "if a and not (b): pass"],
    ["if x==[]or y: pass", "if not x or y: pass"],
    ["if größe==[]or y: pass", "if not größe or y: pass"],
    ["if[]!=größe: pass", "if größe: pass"],
    ["if(x)==True: pass", "if(x): pass"],
    ["if(x==False)or y: pass", "if(not x)or y: pass"],
  ])("keeps keywords and operands apart in %s", (source, expected) => {
    const [finding] = simplifyBooleanCheckFindings(stateOf(source));
    expect(source.slice(0, finding!.from) + finding!.replacement + source.slice(finding!.to)).toBe(expected);
  });

  it("leaves a comparison with a comment between its operands alone", () => {
    expect(check("if (x  # note\n    == True): pass")).toEqual([]);
    expect(check("if (x ==  # note\n    False): pass")).toEqual([]);
    expect(check("if (x == True  # note\n    ): pass")).toEqual(["x == True -> x"]);
  });

  it.each([
    ["a chained lower comparison", "if a < b == True: pass"],
    ["a chained equality", "if a == b == True: pass"],
    ["a chained comparison at the end", "if a == True == b: pass"],
    ["a chained comparison after and", "if a < b == True and c: pass"],
    ["an identity comparison", "if x is True: pass"],
    ["a negated identity comparison", "if x is not False: pass"],
    ["a membership test", "if x in []: pass"],
    ["two literals", "if True == False: pass"],
    ["a list and a boolean", "if [] != True: pass"],
    ["two other operands", "if x == y: pass"],
    ["an assignment", "y = x == True"],
    ["an assertion", "assert x == True"],
    ["a conditional expression", "y = 1 if x == True else 0"],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it.each([
    ["a missing colon", "if x == True\n    pass\n"],
    ["a missing operand", "if x == :\n    pass\n"],
    ["an incomplete boolean expression", "if x == True and :\n    pass\n"],
  ])("skips a statement with %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });
});

describe("the inspection in the editor", () => {
  let facts: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
  const views: EditorView[] = [];
  const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const mount = (doc: string) => {
    const ctx: EditorDocContext = {
      doc: DOC,
      path: PATH,
      language: "python",
      uiMode: "Python",
      readOnly: false,
      virtual: false,
    };
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: [python, pythonSimplifyBooleanCheckExtension(ctx)] }),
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
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a comparison and replaces it from the quick fix", async () => {
    const view = mount("if x == True:\n    pass\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 3 }, end: { line: 0, col: 12 } },
        severity: "info",
        message: "Expression can be simplified",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 5 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Replace boolean expression with 'x'"]);
    const fixes = contributedQuickFixes(view, 3, 12);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ label: "Replace boolean expression with 'x'", quickFix: true });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("if x:\n    pass\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("if x == True: pass");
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

  it("rechecks when the option for comparisons to zero changes", async () => {
    const view = mount("if x == True and y == 0: pass");
    await reported(1);
    setInspections({ [ID]: { options: { [OPTION]: false } } });
    await reported(2);
    setInspections({ [ID]: { options: { [OPTION]: true } } });
    await reported(1);
    expect(diagnosticsFor(PATH)).toMatchObject([{ code: ID, range: { start: { line: 0, col: 3 } } }]);
    expect(contributedQuickFixes(view, 3, 12)).toHaveLength(1);
  });

  it("names the replacement without the space that separates it from a keyword", async () => {
    const view = mount("if(x)==False:\n    pass\n");
    await reported();
    const [fix] = contributedQuickFixes(view, 2, 12);
    expect(fix!.label).toBe("Replace boolean expression with 'not (x)'");
    await fix!.run();
    expect(view.state.doc.toString()).toBe("if not (x):\n    pass\n");
  });

  it("drops comparisons covered by a # noinspection comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      suppressions: [
        { ids: ["PySimplifyBooleanCheck"], range: { start: { line: 0, col: 0 }, end: { line: 3, col: 0 } } },
      ],
    };
    mount("# noinspection PySimplifyBooleanCheck\nif x == True:\n    pass\nif y == False:\n    pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 3, col: 3 }, end: { line: 3, col: 13 } }, code: ID },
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
    const view = mount("if x == True: pass");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Expression can be simplified", "Other problem"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("if x == True: pass");
    await reported();
    const [stale] = contributedQuickFixes(view, 3, 12);
    expect(stale).toMatchObject({ label: "Replace boolean expression with 'x'", quickFix: true });
    view.dispatch({ changes: { from: 3, to: 4, insert: "y" } });
    expect(contributedQuickFixes(view, 3, 12)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("if y == True: pass");
    await vi.waitFor(
      () =>
        expect(contributedQuickFixes(view, 3, 12).map((f) => f.label)).toEqual(["Replace boolean expression with 'y'"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 3, 12);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("if y: pass");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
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
    expect(pythonSimplifyBooleanCheckExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonSimplifyBooleanCheckExtension(ctx(patch))).toEqual([]);
  });
});
