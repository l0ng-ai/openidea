import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import { PYTHON_CHAINED_COMPARISONS_INSPECTION } from "@/platform/inspections";
import type { commands, Diagnostic, PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import {
  chainedComparisonFindings,
  pythonChainedComparisonsExtension,
  type ChainedComparisonOptions,
} from "./pythonChainedComparisons";

const ipc = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  docPythonFacts: vi.fn<typeof commands.docPythonFacts>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: ipc.isTauri,
    commands: { ...actual.commands, docPythonFacts: ipc.docPythonFacts },
  };
});
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const PATH = "/p/chained.py";
const DOC = 7;
const ID = PYTHON_CHAINED_COMPARISONS_INSPECTION;
const OPTION = "ignoreConstantInTheMiddle";
const EMPTY: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
const ok = <T>(data: T) => ({ status: "ok" as const, data });

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

/** Each finding as its source slice and replacement, in source order. */
function check(source: string, options?: ChainedComparisonOptions): { text: string; replacement: string }[] {
  return chainedComparisonFindings(stateOf(source), options).map(({ from, to, replacement }) => ({
    text: source.slice(from, to),
    replacement,
  }));
}

describe("complex chained comparisons", () => {
  it.each([
    ["a < b and b < c", "a < b < c"],
    ["b > a and b < c", "a < b < c"],
    ["a > c and b < c", "a > c > b"],
    ["a == b and b != c", "a == b != c"],
    ["a < c and c == 4", "a < c == 4"],
    ["a >= b >= c and c > d", "a >= b >= c > d"],
    ["b >= a > e and b < c", "e < a <= b < c"],
    ["a < b < c and c <= d", "a < b < c <= d"],
    ["a < c and c < d < e", "a < c < d < e"],
    ["foo.bar < x and x <= arr[0]", "foo.bar < x <= arr[0]"],
    ["a + b < c and c < d * 2", "a + b < c < d * 2"],
  ])("simplifies %s to %s", (source, replacement) => {
    expect(check(source)).toEqual([{ text: source, replacement }]);
  });

  it("reports the whole and expression with its replacement range", () => {
    const source = "if a < b and b < c:\n    pass\n";
    expect(chainedComparisonFindings(stateOf(source))).toEqual([{ from: 3, to: 18, replacement: "a < b < c" }]);
  });

  it("joins operands and operators with single spaces", () => {
    expect(check("a<b and b<c")).toEqual([{ text: "a<b and b<c", replacement: "a < b < c" }]);
  });

  it("matches shared expressions by text, as PyCharm does", () => {
    expect(check("f() < g() and g() < h()")).toEqual([
      { text: "f() < g() and g() < h()", replacement: "f() < g() < h()" },
    ]);
  });

  it("reports each simplifiable level of a nested and chain", () => {
    const source = "a < b and b < c and c < d";
    expect(check(source)).toEqual([
      { text: "a < b and b < c", replacement: "a < b < c" },
      { text: source, replacement: "a < b < c < d" },
    ]);
    expect(check("a < b and b < c and c < d and d < e").at(-1)).toEqual({
      text: "a < b and b < c and c < d and d < e",
      replacement: "a < b < c < d < e",
    });
  });

  it("matches PyCharm's chained comparisons test data", () => {
    const source = "a < c and b < e and e < f and a < b and b < c";
    expect(check(source)).toEqual([
      { text: "a < c and b < e and e < f", replacement: "a < c and b < e < f" },
      { text: source, replacement: "a < c and b < e and e < f and a < b < c" },
    ]);
  });

  it("leaves comparisons that only share a prefix alone", () => {
    expect(check("a > b <= a and a > b")).toEqual([]);
  });

  it("simplifies the comparisons after an unrelated conjunct", () => {
    expect(check("foo and a < b and b < c")).toEqual([
      { text: "foo and a < b and b < c", replacement: "foo and a < b < c" },
    ]);
  });

  it.each([
    "not a < b and b < c",
    "not b > a and b < c",
    "not not a < b and b < c",
    "x and not a < b and b < c",
    "not a < b and b < c or d",
    "not a < b and b < c or d or e",
    "not a < b and b < c if x else d",
  ])("doesn't join the negated comparison of %s", (source) => {
    expect(check(source)).toEqual([]);
  });

  it.each([
    ["not a < b and b < c and c < d", "b < c and c < d", "b < c < d"],
    ["not x and a < b and b < c", "a < b and b < c", "a < b < c"],
    ["not a < b or b < c and c < d", "b < c and c < d", "b < c < d"],
    ["not (a < b and b < c)", "a < b and b < c", "a < b < c"],
    ["a < b and b < c and not c < d", "a < b and b < c", "a < b < c"],
  ])("simplifies the comparisons of %s a not doesn't apply to", (source, before, after) => {
    const fixed = chainedComparisonFindings(stateOf(source)).map(
      ({ from, to, replacement }) => source.slice(0, from) + replacement + source.slice(to),
    );
    expect(fixed).toEqual([source.replace(before, after)]);
  });

  it.each([
    "c < b and d in s == c",
    "c != b and a != d in s != c",
    "c < b and d not in s == c",
    "a > b and 1 is b >= a",
    "a > b and 1 is not b >= a",
  ])("doesn't move the membership or identity comparison of %s", (source) => {
    expect(check(source)).toEqual([]);
  });

  it("keeps a membership comparison that starts the chain", () => {
    expect(check("d in s == b and b < c")).toEqual([{ text: "d in s == b and b < c", replacement: "d in s == b < c" }]);
  });

  it("simplifies inside parentheses but not parenthesized comparisons", () => {
    expect(check("(a < b) and (b < c)")).toEqual([]);
    expect(check("(a < b and b < c)")).toEqual([{ text: "a < b and b < c", replacement: "a < b < c" }]);
  });

  it.each([
    ["an or chain", "a < b or b < c"],
    ["unrelated comparisons", "a < b and c < d"],
    ["a chain PyCharm leaves alone when the operands do not line up", "a > b and c == b - a"],
    ["a shared operand on opposite outer sides", "c > a and b < c"],
    ["opposite-direction comparisons that PyCharm does not simplify", "a < b and b > c"],
    ["membership comparisons", "a in b and b in c"],
    ["negated membership comparisons", "a not in b and b not in c"],
    ["identity comparisons", "a is b and b is c"],
    ["negated identity comparisons", "a is not b and b is not c"],
    ["an existing chain on its own", "a < b < c"],
    ["a broken comparison", "a < b and b < :"],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it.each([
    ["a comment between comparisons", "(a < b and  # comment\n b < c)"],
    ["a newline inside parentheses", "(a < b\n and b < c)"],
    ["a line continuation", "a < b and \\\n    b < c"],
  ])("skips %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("keeps a comment trailing the expression", () => {
    expect(check("a < b and b < c  # comment")).toEqual([{ text: "a < b and b < c", replacement: "a < b < c" }]);
  });

  it("does not slice the document for an and chain without comparisons", () => {
    const state = stateOf("x and y and z and w");
    const tree = completedSyntaxTree(state);
    const slice = vi.spyOn(EditorState.prototype, "sliceDoc");
    try {
      expect(chainedComparisonFindings(state, {}, tree)).toEqual([]);
      expect(slice).not.toHaveBeenCalled();
    } finally {
      slice.mockRestore();
    }
  });

  it("reports a constant in the middle unless the option ignores it", () => {
    expect(check("a < 5 and 5 < b")).toEqual([{ text: "a < 5 and 5 < b", replacement: "a < 5 < b" }]);
    expect(check("a < 5 and 5 < b", { ignoreConstantInTheMiddle: true })).toEqual([]);
    expect(check("a < 'x' and 'x' < b", { ignoreConstantInTheMiddle: true })).toEqual([]);
    expect(check("a < True and True < b", { ignoreConstantInTheMiddle: true })).toEqual([]);
    expect(check("a < 5 and 5 < b and b < c", { ignoreConstantInTheMiddle: true })).toEqual([]);
    expect(check("a < x and x < b", { ignoreConstantInTheMiddle: true })).toEqual([
      { text: "a < x and x < b", replacement: "a < x < b" },
    ]);
    expect(check("a < b and b < 5", { ignoreConstantInTheMiddle: true })).toEqual([
      { text: "a < b and b < 5", replacement: "a < b < 5" },
    ]);
  });
});

describe("the inspection in the editor", () => {
  const views: EditorView[] = [];
  const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const ctx = (overrides: Partial<EditorDocContext> = {}): EditorDocContext => ({
    doc: DOC,
    path: PATH,
    language: "python",
    uiMode: "Python",
    readOnly: false,
    virtual: false,
    ...overrides,
  });

  const mount = (
    doc: string,
    options: { context?: Partial<EditorDocContext>; readOnlyState?: boolean; selection?: number } = {},
  ) => {
    const context = ctx(options.context);
    const state = completedSyntaxState(
      EditorState.create({
        doc,
        ...(options.selection === undefined ? {} : { selection: { anchor: options.selection } }),
        extensions: [
          python,
          lspDoc.of(context),
          pythonChainedComparisonsExtension(context),
          ...(options.readOnlyState ? [EditorState.readOnly.of(true)] : []),
        ],
      }),
    );
    const view = new EditorView({ state });
    views.push(view);
    return view;
  };

  const setInspections = (overrides: Record<string, unknown>) => {
    const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
  };

  beforeEach(() => {
    ipc.isTauri.mockReturnValue(true);
    ipc.docPythonFacts.mockReset().mockImplementation(async () => ok(EMPTY));
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    setFileDiagnostics(PATH, "Python", []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a chain and simplifies it from the quick fix", async () => {
    const view = mount("a < b and b < c\n");
    await reported();
    expect(ipc.docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 15 } },
        severity: "info",
        message: "Simplify chained comparison",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 4 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Simplify chained comparison"]);
    const fixes = contributedQuickFixes(view, 0, 15);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.simplifyChainedComparison:0:15",
      label: "Simplify chained comparison",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("a < b < c\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("a < b and b < c");
    await wait(50);
    expect(ipc.docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(ipc.docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 0, 15)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 15)).toEqual([]);
  });

  it("rechecks when the constant-in-the-middle option changes", async () => {
    const view = mount("a < 5 and 5 < b");
    await reported(1);
    setInspections({ [ID]: { options: { [OPTION]: true } } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    expect(contributedQuickFixes(view, 0, 15)).toEqual([]);
    setInspections({ [ID]: { options: { [OPTION]: false } } });
    await reported(1);
    expect(contributedQuickFixes(view, 0, 15)).toHaveLength(1);
  });

  it("drops comparisons covered by a noinspection comment", async () => {
    const source = "# noinspection PyChainedComparisons\na < b and b < c\nc < d and d < e\nx = c < d and d < e\n";
    ipc.docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        shadowings: [],
        suppressions: [
          { ids: ["PyChainedComparisons"], range: { start: { line: 0, col: 0 }, end: { line: 3, col: 0 } } },
        ],
      }),
    );
    const view = mount(source);
    await reported(1);
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 3, col: 4 }, end: { line: 3, col: 19 } }, code: ID },
    ]);
    const suppressedAt = source.indexOf("a < b");
    expect(contributedQuickFixes(view, suppressedAt, suppressedAt + 15)).toEqual([]);
    const at = source.lastIndexOf("c < d and d < e");
    expect(contributedQuickFixes(view, at, at + 15)).toHaveLength(1);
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
    const view = mount("a < b and b < c");
    await reported(2);
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Other problem", "Simplify chained comparison"].sort());
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual(["Other problem"]);
  });

  it("debounces edits and rechecks after the pause", async () => {
    const view = mount("a < b and c < d");
    await wait(50);
    expect(ipc.docPythonFacts).not.toHaveBeenCalled();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\ne < f and f < g" } });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\nh < i and i < j" } });
    expect(ipc.docPythonFacts).not.toHaveBeenCalled();
    await reported(2);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("ignores results of a run whose document changed while its facts were pending", async () => {
    let resolveFirst!: (value: { status: "ok"; data: PythonFacts }) => void;
    const first = new Promise<{ status: "ok"; data: PythonFacts }>((resolve) => {
      resolveFirst = resolve;
    });
    ipc.docPythonFacts.mockImplementationOnce(() => first);
    const view = mount("a < b and b < c");
    await vi.waitFor(() => expect(ipc.docPythonFacts).toHaveBeenCalledTimes(1));
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x < y and y < z" } });
    resolveFirst(ok(EMPTY));
    await wait(20);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await reported(1);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(2);
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Simplify chained comparison" }]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("a < b and b < c");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 15);
    expect(stale).toMatchObject({ label: "Simplify chained comparison", quickFix: true });
    view.dispatch({ changes: { from: 0, to: 1, insert: "x" } });
    expect(contributedQuickFixes(view, 0, 15)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("x < b and b < c");
    await vi.waitFor(
      () => expect(contributedQuickFixes(view, 0, 15).map((f) => f.label)).toEqual(["Simplify chained comparison"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 0, 15);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("x < b < c");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("offers no fix in a read-only view", async () => {
    const view = mount("a < b and b < c", { readOnlyState: true, selection: 4 });
    await reported();
    expect(contributedQuickFixes(view, 0, 15)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("applies only to writable Python documents", () => {
    expect(pythonChainedComparisonsExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonChainedComparisonsExtension(ctx(patch))).toEqual([]);
  });

  it("publishes nothing outside Tauri", async () => {
    ipc.isTauri.mockReturnValue(false);
    mount("a < b and b < c");
    await wait(20);
    expect(ipc.docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
