import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  enabledByDefault,
  PYTHON_AUGMENT_ASSIGNMENT_INSPECTION as ID,
  PYTHON_AUGMENT_ASSIGNMENT_PRODUCER,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { augmentAssignmentFindings, pythonAugmentAssignmentExtension } from "./pythonAugmentAssignment";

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

/** Each finding as `assignment -> replacement`, in source order. */
function check(source: string): string[] {
  return augmentAssignmentFindings(stateOf(source)).map(
    ({ from, to, replacement }) => `${source.slice(from, to)} -> ${replacement}`,
  );
}

describe("augmented assignment", () => {
  it.each([
    ["addition with the target on the left", "x = x + 1", "x = x + 1 -> x += 1"],
    ["subtraction", "x = x - 1", "x = x - 1 -> x -= 1"],
    ["multiplication", "x = x * 2", "x = x * 2 -> x *= 2"],
    ["true division", "x = x / 2", "x = x / 2 -> x /= 2"],
    ["floor division", "x = x // 2", "x = x // 2 -> x //= 2"],
    ["remainder", "x = x % 2", "x = x % 2 -> x %= 2"],
    ["power", "x = x ** 2", "x = x ** 2 -> x **= 2"],
    ["bitwise and", "x = x & 1", "x = x & 1 -> x &= 1"],
    ["bitwise or", "x = x | 1", "x = x | 1 -> x |= 1"],
    ["bitwise xor", "x = x ^ 1", "x = x ^ 1 -> x ^= 1"],
    ["left shift", "x = x << 1", "x = x << 1 -> x <<= 1"],
    ["right shift", "x = x >> 1", "x = x >> 1 -> x >>= 1"],
    ["a number on the left", "x = 1 + x", "x = 1 + x -> x += 1"],
    ["multiplication with the target on the right", "x = 2 * x", "x = 2 * x -> x *= 2"],
    ["bitwise or with the target on the right", "x = 1 | x", "x = 1 | x -> x |= 1"],
    ["bitwise and with the target on the right", "x = 1 & x", "x = 1 & x -> x &= 1"],
    ["a hex number", "x = x + 0x10", "x = x + 0x10 -> x += 0x10"],
    ["an underscored number", "x = x + 1_000", "x = x + 1_000 -> x += 1_000"],
    ["a float", "x = x + 1.5", "x = x + 1.5 -> x += 1.5"],
    ["a complex number", "x = x + 1j", "x = x + 1j -> x += 1j"],
    ["a single-quoted string", "x = x + 's'", "x = x + 's' -> x += 's'"],
    ["a raw string", 'x = x + r"s"', 'x = x + r"s" -> x += r"s"'],
    ["a bytes string", 'x = x + b"s"', 'x = x + b"s" -> x += b"s"'],
    ["a triple-quoted string", 'x = x + """s"""', 'x = x + """s""" -> x += """s"""'],
    ["a plain f-string", 'x = x + f"abc"', 'x = x + f"abc" -> x += f"abc"'],
    ["True", "x = x + True", "x = x + True -> x += True"],
    ["False", "x = x + False", "x = x + False -> x += False"],
    ["None", "x = x + None", "x = x + None -> x += None"],
    ["a boolean on the left", "x = True + x", "x = True + x -> x += True"],
    ["no spaces", "x=x+1", "x=x+1 -> x += 1"],
    ["extra spaces", "x  =  x  +  1", "x  =  x  +  1 -> x += 1"],
    ["a trailing comment", "x = x + 1  # c", "x = x + 1 -> x += 1"],
    ["a statement before a semicolon", "x = x + 1; y = 2", "x = x + 1 -> x += 1"],
    ["a statement in a function body", "def f():\n    x = x + 1\n", "x = x + 1 -> x += 1"],
    ["a statement in an if body", "if c:\n    x = x + 1\n", "x = x + 1 -> x += 1"],
  ])("finds %s", (_name, source, expected) => {
    expect(check(source)).toEqual([expected]);
  });

  it("reports the whole assignment with its replacement and target end", () => {
    expect(augmentAssignmentFindings(stateOf("x = x + 1\n"))).toEqual([
      { from: 0, to: 9, replacement: "x += 1", targetEnd: 1 },
    ]);
    expect(augmentAssignmentFindings(stateOf("x = 1 + x\n\ncount = count * 2\n"))).toEqual([
      { from: 0, to: 9, replacement: "x += 1", targetEnd: 1 },
      { from: 11, to: 28, replacement: "count *= 2", targetEnd: 16 },
    ]);
  });

  it("reports several assignments in source order", () => {
    expect(check("x = x + 1; y = y * 2\n")).toEqual(["x = x + 1 -> x += 1", "y = y * 2 -> y *= 2"]);
    expect(check("a = a + 1\nb = b - 2\n")).toEqual(["a = a + 1 -> a += 1", "b = b - 2 -> b -= 2"]);
  });

  it.each([
    ["the target on the right of subtraction", "x = 1 - x"],
    ["the target on the right of true division", "x = 1 / x"],
    ["the target on the right of floor division", "x = 1 // x"],
    ["the target on the right of remainder", "x = 1 % x"],
    ["the target on the right of power", "x = 1 ** x"],
    ["the target on the right of left shift", "x = 1 << x"],
    ["the target on the right of right shift", "x = 1 >> x"],
    ["the target on the right of xor", "x = 1 ^ x"],
    ["matrix multiplication", "x = x @ 1"],
    ["a string on the left", 'x = "a" + x'],
    ["bytes on the left", 'x = b"a" + x'],
    ["another variable", "x = x + y"],
    ["the target on the right and another name on the left", "x = y + x"],
    ["the same name on both sides", "x = x + x"],
    ["a call", "x = x + f()"],
    ["an attribute", "x = x + obj.y"],
    ["a subscript", "x = x + a[0]"],
    ["a nested binary expression", "x = x + (y + 1)"],
    ["a longer sum", "x = x + 1 + 2"],
    ["a unary minus", "x = x + -1"],
    ["a unary bitwise not", "x = x + ~1"],
    ["a parenthesized literal", "x = x + (1)"],
    ["a parenthesized target", "x = (x) + 1"],
    ["a list literal", "x = x + [1]"],
    ["a dict literal", "x = x + {}"],
    ["an empty tuple", "x = x + ()"],
    ["an ellipsis", "x = x + ..."],
    ["an f-string with a replacement", 'x = x + f"a{b}"'],
    ["an implicitly concatenated string", 'x = x + "a" "b"'],
    ["a chained assignment", "a = b = x + 1"],
    ["a chained assignment to the target", "x = y = x + 1"],
    ["an annotated assignment", "x: int = x + 1"],
    ["a tuple target", "a, b = x + 1"],
    ["a trailing comma", "x = x + 1,"],
    ["a parenthesized right side", "x = (x + 1)"],
    ["a conditional expression", "x = x + 1 if c else y"],
    ["an or expression", "x = x + 1 or y"],
    ["a negated expression", "x = not x + 1"],
    ["an augmented assignment already", "x += 1"],
    ["an attribute target", "obj.x = obj.x + 1"],
    ["a subscript target", "x[0] = x[0] + 1"],
    ["a backslash continuation", "x = x + \\\n    1"],
    ["a backslash before the value", "x = \\\n    x + 1"],
    ["a backslash before the operator", "x = x \\\n    + 1"],
    ["a backslash before the equals sign", "x \\\n    = x + 1"],
    ["a missing right operand", "x = x +"],
    ["a missing value", "x ="],
    ["an unclosed parenthesis", "x = x + (1"],
    ["an incomplete sum", "x = x + 1 +"],
  ])("skips %s", (_name, source) => {
    expect(check(source)).toEqual([]);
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
        EditorState.create({ doc, extensions: [python, pythonAugmentAssignmentExtension(ctx), ...extra] }),
      ),
    });
    views.push(view);
    return view;
  };

  const setInspections = (overrides: Record<string, unknown>) => {
    const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
  };

  // The inspection is off by default, as in PyCharm.
  const enable = () => setInspections({ [ID]: { enabled: true } });

  beforeEach(() => {
    facts = { classes: [], suppressions: [], shadowings: [] };
    docPythonFacts.mockReset().mockImplementation(async () => ({ status: "ok" as const, data: facts }));
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    setFileDiagnostics(PATH, PYTHON_AUGMENT_ASSIGNMENT_PRODUCER, []);
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports an assignment and rewrites it from the quick fix", async () => {
    enable();
    const view = mount("x = x + 1\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 9 } },
        severity: "info",
        message: "Assignment can be replaced with an augmented assignment",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 4 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Replace assignment with augmented assignment"]);
    const fixes = contributedQuickFixes(view, 0, 9);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.augmentAssignment:0:9",
      label: "Replace assignment with augmented assignment",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("x += 1\n");
    expect(view.state.selection.main.head).toBe("x += 1".length);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("rewrites an assignment whose target stands on the right", async () => {
    enable();
    const view = mount("x = 1 + x\n");
    await reported();
    const [fix] = contributedQuickFixes(view, 0, 9);
    expect(fix).toBeDefined();
    await fix!.run();
    expect(view.state.doc.toString()).toBe("x += 1\n");
  });

  it("is off by default, turns on with the profile and follows its severity", async () => {
    expect(enabledByDefault(ID)).toBe(false);
    const view = mount("x = x + 1\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 9)).toEqual([]);

    enable();
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 0, 9)).toHaveLength(1);

    setInspections({ [ID]: { enabled: true, severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });

    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 9)).toEqual([]);
  });

  it("drops assignments covered by a # noinspection comment, including at the end of its range", async () => {
    enable();
    facts = {
      classes: [],
      shadowings: [],
      // Ends at the first column of `y = y + 2`; the suppression range end is inclusive.
      suppressions: [{ ids: ["PyAugmentAssignment"], range: { start: { line: 0, col: 0 }, end: { line: 2, col: 0 } } }],
    };
    mount("# noinspection PyAugmentAssignment\nx = x + 1\ny = y + 2\nz = z + 3\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 3, col: 0 }, end: { line: 3, col: 9 } }, code: ID },
    ]);
  });

  it("leaves other diagnostics of the file untouched when it clears its own", async () => {
    enable();
    const other: Diagnostic = {
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
      severity: "warning",
      message: "Other problem",
      source: "Python",
      code: "E1",
    };
    setFileDiagnostics(PATH, "Python", [other]);
    const view = mount("x = x + 1\n");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Assignment can be replaced with an augmented assignment", "Other problem"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    enable();
    const view = mount("x = x + 1\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 9);
    expect(stale).toMatchObject({ label: "Replace assignment with augmented assignment", quickFix: true });
    view.dispatch({ changes: { from: 8, to: 9, insert: "2" } });
    expect(contributedQuickFixes(view, 0, 9)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("x = x + 2\n");
    await vi.waitFor(
      () =>
        expect(contributedQuickFixes(view, 0, 9).map((f) => f.label)).toEqual([
          "Replace assignment with augmented assignment",
        ]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 0, 9);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("x += 2\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    enable();
    const view = mount("x = x + 1\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 0, 9)).toEqual([]);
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
    expect(pythonAugmentAssignmentExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonAugmentAssignmentExtension(ctx(patch))).toEqual([]);
  });
});
