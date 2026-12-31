import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { Tree } from "@lezer/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import { PYTHON_UNNECESSARY_BACKSLASH_INSPECTION } from "@/platform/inspections";
import type { commands, PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import {
  pythonUnnecessaryBackslashExtension,
  unnecessaryBackslashFindings,
  type UnnecessaryBackslashFinding,
} from "./pythonUnnecessaryBackslash";

const ipc = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  docPythonFacts: vi.fn<typeof commands.docPythonFacts>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: ipc.isTauri,
    commands: { ...real.commands, docPythonFacts: ipc.docPythonFacts },
  };
});

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const PATH = "/p/b.py";
const EMPTY: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
const ok = <T>(data: T) => ({ status: "ok" as const, data });

const views: EditorView[] = [];

const ctx = (overrides: Partial<EditorDocContext> = {}): EditorDocContext => ({
  doc: 3,
  path: PATH,
  language: "python",
  uiMode: "Python",
  readOnly: false,
  virtual: false,
  ...overrides,
});

function mount(
  doc: string,
  options: { context?: Partial<EditorDocContext>; readOnlyState?: boolean; selection?: number } = {},
): EditorView {
  const context = ctx(options.context);
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      ...(options.selection === undefined ? {} : { selection: { anchor: options.selection } }),
      extensions: [
        python,
        lspDoc.of(context),
        pythonUnnecessaryBackslashExtension(context),
        ...(options.readOnlyState ? [EditorState.readOnly.of(true)] : []),
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

function scan(doc: string): UnnecessaryBackslashFinding[] {
  return unnecessaryBackslashFindings(completedSyntaxState(EditorState.create({ doc, extensions: [python] })));
}

/** `doc` with the given findings removed in reverse order, so all offsets stay those of `doc`. */
function applyFindings(doc: string, findings: readonly UnnecessaryBackslashFinding[]): string {
  let out = doc;
  for (const finding of [...findings].reverse()) {
    out = out.slice(0, finding.from) + finding.insert + out.slice(finding.end);
  }
  return out;
}

/** The document after applying each finding's quick fix on its own. */
const fixed = (doc: string) => scan(doc).map((finding) => applyFindings(doc, [finding]));
const allFixed = (doc: string) => applyFindings(doc, scan(doc));

beforeEach(() => {
  ipc.isTauri.mockReturnValue(true);
  ipc.docPythonFacts.mockReset().mockResolvedValue(ok(EMPTY));
  useProject.setState({ settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
});

describe("unnecessaryBackslashFindings", () => {
  it("reports continuations inside parentheses, lists, dicts, sets, tuples, calls, params and classes", () => {
    const cases: [string, string][] = [
      ["a = ('first', \\\n     'second', 'third')\n", "a = ('first', 'second', 'third')\n"],
      ["if (a and \\\n    b):\n    pass\n", "if (a and b):\n    pass\n"],
      ["x = ((1 + \\\n    2) * 3)\n", "x = ((1 + 2) * 3)\n"],
      ["x = [1, \\\n    2]\n", "x = [1, 2]\n"],
      ["x = [\\\n    1]\n", "x = [1]\n"],
      ["x = {1: \\\n    2}\n", "x = {1: 2}\n"],
      ["x = {1, \\\n    2}\n", "x = {1, 2}\n"],
      ["x = (1, \\\n    2)\n", "x = (1, 2)\n"],
      ["f(\\\n    a)\n", "f(a)\n"],
      ["f(a, \\\n    b)\n", "f(a, b)\n"],
      ["def f(a, \\\n    b):\n    pass\n", "def f(a, b):\n    pass\n"],
      ["class C(\\\n    Base):\n    pass\n", "class C(Base):\n    pass\n"],
      ['x = ("a" \\\n    "b")\n', 'x = ("a" "b")\n'],
      ["x = [i for i in items \\\n    if i]\n", "x = [i for i in items if i]\n"],
      ["x = d[0, \\\n    1]\n", "x = d[0, 1]\n"],
      ["from x import (a, \\\n    b)\n", "from x import (a, b)\n"],
    ];
    for (const [src, expected] of cases) {
      const found = scan(src);
      expect(found).toHaveLength(1);
      expect(src.slice(found[0]!.from, found[0]!.to)).toBe("\\");
      expect(fixed(src)).toEqual([expected]);
    }
  });

  it("reports the backslash with the removal span and replacement", () => {
    const src = "x = [1, \\\n    2]\n";
    const at = src.indexOf("\\");
    expect(scan(src)).toEqual([{ from: at, to: at + 1, end: src.indexOf("2]"), insert: "" }]);
  });

  it("handles nested containers and multiple continuations in source order", () => {
    const nested = "x = [{\n    1: (2, \\\n        3)\n}]\n";
    expect(scan(nested)).toHaveLength(1);
    expect(allFixed(nested)).toBe("x = [{\n    1: (2, 3)\n}]\n");

    const two = "x = [1, \\\n    2, \\\n    3]\n";
    const found = scan(two);
    expect(found).toHaveLength(2);
    expect(found[0]!.from).toBeLessThan(found[1]!.from);
    expect(allFixed(two)).toBe("x = [1, 2, 3]\n");
  });

  it("inserts a space only when removing the continuation would merge tokens", () => {
    expect(allFixed("if (a and\\\n    b):\n    pass\n")).toBe("if (a and b):\n    pass\n");
    expect(allFixed("x = (not\\\n    a)\n")).toBe("x = (not a)\n");
    expect(allFixed('x = ("a"\\\n    "b")\n')).toBe('x = ("a""b")\n');
  });

  it("leaves a backslash followed by spaces alone, since Python only continues on an immediate line break", () => {
    expect(scan("x = [1, \\  \n    2]\n")).toEqual([]);
  });

  it("skips the syntax scan when no line ends with a backslash", () => {
    const state = completedSyntaxState(EditorState.create({ doc: "x = (1 + 2)\n", extensions: [python] }));
    const tree = {
      get length(): number {
        throw new Error("the syntax tree should not be read");
      },
      iterate() {
        throw new Error("the syntax tree should not be iterated");
      },
    } as unknown as Tree;
    expect(unnecessaryBackslashFindings(state, tree)).toEqual([]);
    expect(scan("x = (1 + 2)\n")).toEqual([]);
  });

  it("still reports a continuation with CRLF line endings", () => {
    const src = "x = [1, \\\r\n    2]\r\n";
    const state = completedSyntaxState(EditorState.create({ doc: src, extensions: [python] }));
    const found = unnecessaryBackslashFindings(state);
    expect(found).toHaveLength(1);
    expect(state.doc.sliceString(found[0]!.from, found[0]!.to)).toBe("\\");
    expect(applyFindings(state.doc.toString(), found)).toBe("x = [1, 2]\n");
  });

  const outside: [string, string][] = [
    ["outside brackets in an if", "if a and \\\n    b:\n    pass\n"],
    ["outside brackets in an expression", "x = 1 + \\\n    2\n"],
    ["outside brackets in an implicit string concatenation", 'x = "a" \\\n    "b"\n'],
    ["in a bare tuple", "x = 1, \\\n    2\n"],
    ["in an unbracketed lambda parameter list", "x = lambda a, \\\n    b: a\n"],
    ["in an import without parentheses", "from x import a, \\\n    b\n"],
  ];
  it.each(outside)("does not report the continuation %s", (_name, src) => {
    expect(scan(src)).toEqual([]);
  });

  it("never reports backslashes inside strings or comments", () => {
    // Line continuation inside a single-quoted string literal in parentheses.
    expect(scan('x = ("a \\\n b")\n')).toEqual([]);
    // Backslash at the end of a triple-quoted string line.
    expect(scan('x = ("""a \\\n b""")\n')).toEqual([]);
    expect(scan('x = (r"""a \\\n b""")\n')).toEqual([]);
    // Backslash in a comment inside parentheses.
    expect(scan("f(a,  # note \\\n    b)\n")).toEqual([]);
    // Backslashes in f-strings are inside the string token.
    expect(scan('x = (f"{a}")\ny = 1 + \\\n    2\n')).toEqual([]);
  });

  it("ignores brackets that appear inside strings or comments when counting depth", () => {
    expect(scan('x = "("\ny = 1 + \\\n    2\n')).toEqual([]);
    expect(scan("x = 1  # (\ny = 2 + \\\n    3\n")).toEqual([]);
    expect(allFixed('f(")", \\\n    a)\n')).toBe('f(")", a)\n');
    expect(allFixed("f(a,  # )\n    b, \\\n    c)\n")).toBe("f(a,  # )\n    b, c)\n");
  });
});

describe("the inspection in the editor", () => {
  const reported = (count: number, timeout = 2000) =>
    vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout });

  it("reports the backslash with the inspection's message, severity and range", async () => {
    const doc = "x = [1, \\\n    2]\n";
    mount(doc);
    await reported(1);
    expect(ipc.docPythonFacts).toHaveBeenCalledWith(3);
    const at = doc.indexOf("\\");
    const found = diagnosticsFor(PATH);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      severity: "warning",
      source: "Python",
      message: "Unnecessary backslash in the expression",
      code: PYTHON_UNNECESSARY_BACKSLASH_INSPECTION,
    });
    expect(found[0]!.range).toEqual({ start: { line: 0, col: at }, end: { line: 0, col: at + 1 } });
  });

  it("applies a profile severity override and turns off with the profile", async () => {
    const doc = "x = [1, \\\n    2]\n";
    const at = doc.indexOf("\\");
    const settings = (override: Record<string, unknown>) => ({
      inspections: { profile: "default", default: override, project: {}, ideProfiles: {}, projectProfiles: {} },
    });
    useProject.setState({
      settings: settings({ [PYTHON_UNNECESSARY_BACKSLASH_INSPECTION]: { severity: "error" } }) as never,
    });
    const view = mount(doc);
    await reported(1);
    expect(diagnosticsFor(PATH).map((d) => d.severity)).toEqual(["error"]);

    useProject.setState({
      settings: settings({ [PYTHON_UNNECESSARY_BACKSLASH_INSPECTION]: { enabled: false } }) as never,
    });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);

    useProject.setState({ settings: null });
    await reported(1);
  });

  it("offers the quick fix on the backslash and applies it", async () => {
    const doc = "x = [1, \\\n    2]\n";
    const at = doc.indexOf("\\");
    const view = mount(doc);
    await reported(1);
    const quick = contributedQuickFixes(view, at, at + 1);
    expect(quick).toHaveLength(1);
    expect(quick[0]).toMatchObject({
      label: "Remove unnecessary backslash in expression",
      quickFix: true,
    });
    const before = at - 1;
    expect(contributedQuickFixes(view, before, before)).toEqual([]);
    view.dispatch({ selection: { anchor: at } });
    expect(contributedIntentions(view).map((intention) => intention.label)).toEqual([
      "Remove unnecessary backslash in expression",
    ]);
    view.dispatch({ selection: { anchor: before } });
    expect(contributedIntentions(view)).toEqual([]);

    quick[0]!.run();
    expect(view.state.doc.toString()).toBe("x = [1, 2]\n");
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("keeps tokens apart when the quick fix removes a backslash without surrounding space", async () => {
    const doc = "if (a and\\\n    b):\n    pass\n";
    const at = doc.indexOf("\\");
    const view = mount(doc);
    await reported(1);
    const quick = contributedQuickFixes(view, at, at + 1);
    expect(quick).toHaveLength(1);
    quick[0]!.run();
    expect(view.state.doc.toString()).toBe("if (a and b):\n    pass\n");
  });

  it("drops the findings that a matching noinspection comment covers", async () => {
    const doc = "x = [1, \\\n    2]\ny = [3, \\\n    4]\n";
    ipc.docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        suppressions: [
          { ids: ["PyUnnecessaryBackslash"], range: { start: { line: 0, col: 0 }, end: { line: 1, col: 0 } } },
        ],
        shadowings: [],
      }),
    );
    const view = mount(doc);
    await reported(1);
    expect(diagnosticsFor(PATH).map((d) => [d.range.start.line, d.range.start.col])).toEqual([[2, 8]]);
    const first = doc.indexOf("\\");
    const second = doc.lastIndexOf("\\");
    expect(contributedQuickFixes(view, first, first + 1)).toEqual([]);
    expect(contributedQuickFixes(view, second, second + 1)).toHaveLength(1);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("x = [1, \\\n    2]\n");
    await reported(1);
    expect(diagnosticsFor(PATH)[0]!.range.start.col).toBe(8);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "f(\\\n    a)\n" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)[0]?.range.start.col).toBe(2), { timeout: 2000 });
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("ignores results of a run whose document changed while its facts were pending", async () => {
    let resolveFirst!: (value: { status: "ok"; data: PythonFacts }) => void;
    const first = new Promise<{ status: "ok"; data: PythonFacts }>((resolve) => {
      resolveFirst = resolve;
    });
    ipc.docPythonFacts.mockImplementationOnce(() => first);
    const view = mount("x = [1, \\\n    2]\n");
    await vi.waitFor(() => expect(ipc.docPythonFacts).toHaveBeenCalledTimes(1));
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "y = {1: \\\n    2}\n" } });
    resolveFirst({ status: "ok", data: EMPTY });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(diagnosticsFor(PATH)).toEqual([]);
    await reported(1);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("offers no fix in a read-only view", async () => {
    const doc = "x = [1, \\\n    2]\n";
    const at = doc.indexOf("\\");
    const view = mount(doc, { readOnlyState: true, selection: at });
    await reported(1);
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("publishes nothing for a file without redundant backslashes", async () => {
    mount("x = 1 + \\\n    2\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ipc.docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("applies only to writable Python documents", () => {
    expect(pythonUnnecessaryBackslashExtension(ctx({ language: "typescript" }))).toEqual([]);
    expect(pythonUnnecessaryBackslashExtension(ctx({ virtual: true }))).toEqual([]);
    expect(pythonUnnecessaryBackslashExtension(ctx({ readOnly: true }))).toEqual([]);
    expect(pythonUnnecessaryBackslashExtension(ctx({ doc: -1 }))).toEqual([]);
    expect(pythonUnnecessaryBackslashExtension(ctx())).not.toEqual([]);
  });

  it("publishes nothing outside Tauri", async () => {
    ipc.isTauri.mockReturnValue(false);
    mount("x = [1, \\\n    2]\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ipc.docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
