import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import {
  PYTHON_DUPLICATE_DICT_KEYS_INSPECTION as ID,
  PYTHON_DUPLICATE_DICT_KEYS_PRODUCER,
} from "@/platform/inspections";
import { commands, type PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { duplicateDictKeyFindings, pythonDuplicateDictKeysExtension } from "./pythonDuplicateDictKeys";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));
const findingsOf = (source: string) => duplicateDictKeyFindings(stateOf(source));
const check = (source: string) => findingsOf(source).map(({ from, to }) => source.slice(from, to));
const keyValues = (source: string) => findingsOf(source).map((f) => f.key);

function fixed(source: string, occurrence = -1): string {
  const findings = findingsOf(source);
  const finding = occurrence < 0 ? findings[findings.length - 1] : findings[occurrence];
  if (!finding || !finding.changes) throw new Error("expected a quick fix");
  let out = source;
  for (const change of [...finding.changes].sort((a, b) => b.from - a.from || b.to - a.to))
    out = out.slice(0, change.from) + out.slice(change.to);
  return out;
}

describe("duplicateDictKeyFindings", () => {
  it("reports every occurrence of a duplicate key in a dictionary literal", () => {
    expect(check("{'a': 1, 'a': 2}")).toEqual(["'a'", "'a'"]);
    expect(keyValues("{'a': 1, 'a': 2}")).toEqual(["a", "a"]);
    expect(check("{'a': 1, 'a': 2, 'a': 3}")).toEqual(["'a'", "'a'", "'a'"]);
    expect(check("{'a': 1, 'b': 1}")).toEqual([]);
    expect(check("{'a': 1, 'b': 2}")).toEqual([]);
    expect(check("{'a': 1}")).toEqual([]);
    expect(check("{}")).toEqual([]);
  });

  it("checks nested dictionaries independently", () => {
    expect(check("{'a': {'x': 1, 'x': 2}, 'a': 3}")).toEqual(["'a'", "'x'", "'x'", "'a'"]);
  });

  it("compares string literals by decoded value", () => {
    expect(check("{'a': 1, \"a\": 2, '''a''': 3}")).toEqual(["'a'", '"a"', "'''a'''"]);
    expect(check('{"\\x61": 1, "a": 2}')).toEqual(['"\\x61"', '"a"']);
    expect(check('{"\\u00e9": 1, "é": 2}')).toEqual(['"\\u00e9"', '"é"']);
    expect(check("{u'a': 1, 'a': 2}")).toEqual(["u'a'", "'a'"]);
    expect(check('{"a" "b": 1, "ab": 2}')).toEqual(['"a" "b"', '"ab"']);
    expect(check("{f\"a\": 1, 'a': 2}")).toEqual(['f"a"', "'a'"]);
    expect(check('{f"{{x}}": 1, "{x}": 2}')).toEqual(['f"{{x}}"', '"{x}"']);
    expect(check('{"\\N{EM DASH}": 1, "\\N{EM DASH}": 2}')).toEqual([]);
  });

  it("keeps raw strings, bytes and str apart", () => {
    expect(check("{r'\\n': 1, '\\n': 2}")).toEqual([]);
    expect(check("{r'\\n': 1, r'\\n': 2}")).toEqual(["r'\\n'", "r'\\n'"]);
    expect(check("{R'\\n': 1, r'\\n': 2}")).toEqual(["R'\\n'", "r'\\n'"]);
    expect(check("{b'a': 1, 'a': 2}")).toEqual([]);
    expect(check("{b'a': 1, b'a': 2}")).toEqual(["b'a'", "b'a'"]);
    expect(check("{rb'\\n': 1, br'\\n': 2}")).toEqual(["rb'\\n'", "br'\\n'"]);
    expect(check("{b'\\n': 1, rb'\\n': 2}")).toEqual([]);
  });

  it("skips dynamic keys, parenthesized keys and unpacking", () => {
    expect(check("{f(): 1, f(): 2}")).toEqual([]);
    expect(check("{d['a']: 1, d['a']: 2}")).toEqual([]);
    expect(check("{(1, 2): 1, (1, 2): 2}")).toEqual([]);
    expect(check("{(x): 1, (x): 2}")).toEqual([]);
    expect(check("{x + 1: 1, x + 1: 2}")).toEqual([]);
    expect(check("{'a' if c else 'b': 1, 'a' if c else 'b': 2}")).toEqual([]);
    expect(check('{f"{x}": 1, f"{x}": 2}')).toEqual([]);
    expect(check("{**d, **d}")).toEqual([]);
    expect(check("{'a': 1, 'a':")).toEqual([]);
  });

  it("normalizes numeric keys by value", () => {
    expect(check("{1: 'a', 1.0: 'b', 1e0: 'c', 0x1: 'd', +1: 'e', 1+0j: 'f'}")).toEqual([
      "1",
      "1.0",
      "1e0",
      "0x1",
      "+1",
      "1+0j",
    ]);
    expect(check("{0: 'a', -0: 'b', 0.0: 'c', 0j: 'd'}")).toEqual(["0", "-0", "0.0", "0j"]);
    expect(check("{1j: 'a', 1.0j: 'b', 0+1j: 'c'}")).toEqual(["1j", "1.0j", "0+1j"]);
    expect(check("{1j: 'a', 1: 'b'}")).toEqual([]);
    expect(check("{1+2j: 'a', 1+2.0j: 'b'}")).toEqual(["1+2j", "1+2.0j"]);
    expect(check("{1-2j: 'a', 1-2.0j: 'b'}")).toEqual(["1-2j", "1-2.0j"]);
    expect(check("{1.5: 'a', 1.50: 'b'}")).toEqual(["1.5", "1.50"]);
    expect(check("{1_000: 'a', 1000: 'b'}")).toEqual(["1_000", "1000"]);
    expect(check("{0x_FF: 'a', 255: 'b'}")).toEqual(["0x_FF", "255"]);
    expect(check("{1000: 'a', 1e3: 'b'}")).toEqual(["1000", "1e3"]);
    expect(check("{1e3: 'a', 1000.0: 'b'}")).toEqual(["1e3", "1000.0"]);
    expect(check("{-1: 'a', -1.0: 'b'}")).toEqual(["-1", "-1.0"]);
    expect(keyValues("{1: 'a', 1.0: 'b'}")).toEqual(["1", "1"]);
  });

  it("keeps True, False and None separate from numbers", () => {
    expect(check("{True: 1, 1: 2}")).toEqual([]);
    expect(check("{False: 1, 0: 2}")).toEqual([]);
    expect(check("{True: 1, True: 2}")).toEqual(["True", "True"]);
    expect(check("{False: 1, False: 2}")).toEqual(["False", "False"]);
    expect(check("{None: 1, None: 2}")).toEqual(["None", "None"]);
    expect(check("{True: 1, False: 2, None: 3}")).toEqual([]);
  });

  it("compares plain names and dotted attribute chains by source text", () => {
    expect(check("{x: 1, x: 2}")).toEqual(["x", "x"]);
    expect(keyValues("{x: 1, x: 2}")).toEqual(["x", "x"]);
    expect(check("{a.b: 1, a.b: 2}")).toEqual(["a.b", "a.b"]);
    expect(check("{a.b.c: 1, a.b.c: 2}")).toEqual(["a.b.c", "a.b.c"]);
    expect(check("{a.b: 1, a.c: 2}")).toEqual([]);
    expect(check("{x: 1, 'x': 2}")).toEqual([]);
    expect(check("{a[0]: 1, a[0]: 2}")).toEqual([]);
    expect(check("{a.b(): 1, a.b(): 2}")).toEqual([]);
    expect(check("{a.b: 1, (a.b): 2}")).toEqual([]);
  });

  it("reports duplicate keyword arguments of dict()", () => {
    expect(check("dict(a=1, a=2)")).toEqual(["a", "a"]);
    expect(keyValues("dict(a=1, a=2)")).toEqual(["a", "a"]);
    expect(check("dict(a=1, b=2)")).toEqual([]);
    expect(check("dict(a=1, A=2)")).toEqual([]);
    expect(check("dict(**kw, a=1, a=2)")).toEqual(["a", "a"]);
    expect(findingsOf("dict(a=1, a=2)").map((f) => f.changes)).toEqual([null, null]);
  });

  it("reports duplicate keys in a list or tuple of pairs passed to dict()", () => {
    expect(check("dict([('a', 1), ('a', 2)])")).toEqual(["'a'", "'a'"]);
    expect(check("dict((('a', 1), ('a', 2)))")).toEqual(["'a'", "'a'"]);
    expect(check("dict(([('a', 1), ('a', 2)]))")).toEqual(["'a'", "'a'"]);
    expect(check("dict([('a', 1, 2), ('a', 3)])")).toEqual([]);
    expect(check("dict([['a', 1], ['a', 2]])")).toEqual([]);
    expect(check("dict(['a', 'a'])")).toEqual([]);
    expect(check("dict(('a', 1))")).toEqual([]);
    expect(check("dict([('a', 1)], a=2)")).toEqual(["'a'", "a"]);
    expect(check("dict([(1, 2), (1, 3)])")).toEqual(["1", "1"]);
    expect(findingsOf("dict([('a', 1), ('a', 2)])").map((f) => f.changes)).toEqual([null, null]);
  });

  it("ignores dict() when the name is bound or imported", () => {
    expect(check("dict = lambda **kw: kw\ndict(a=1, a=2)")).toEqual([]);
    expect(check("from mod import dict\ndict(a=1, a=2)")).toEqual([]);
    expect(check("import dict.sub\ndict(a=1, a=2)")).toEqual([]);
    expect(check("import mod as dict\ndict(a=1, a=2)")).toEqual([]);
    expect(check("def dict(**kw):\n    pass\ndict(a=1, a=2)")).toEqual([]);
    expect(check("def f(dict):\n    pass\ndict(a=1, a=2)")).toEqual([]);
    expect(check("class dict:\n    pass\ndict(a=1, a=2)")).toEqual([]);
    expect(check("from mod import dict as other\ndict(a=1, a=2)")).toEqual(["a", "a"]);
    expect(check("dict = 1\n{'a': 1, 'a': 2}")).toEqual(["'a'", "'a'"]);
  });

  it("removes a duplicate entry from a single-line literal", () => {
    expect(fixed("{'a': 1, 'a': 2, 'b': 3}")).toBe("{'a': 1, 'b': 3}");
    expect(fixed("{'a': 1, 'a': 2}")).toBe("{'a': 1}");
    expect(fixed("{'a': 1, 'a': 2}", 0)).toBe("{'a': 2}");
    expect(fixed("{'a': 1, 'b': 2, 'a': 3}")).toBe("{'a': 1, 'b': 2}");
    expect(fixed("d = {'a': 1, 'a': 2}")).toBe("d = {'a': 1}");
  });

  it("removes duplicate entries from multi-line literals keeping lines", () => {
    expect(fixed("d = {\n    'a': 1,\n    'a': 2,\n    'b': 3,\n}\n")).toBe("d = {\n    'a': 1,\n    'b': 3,\n}\n");
    expect(fixed("d = {\n    'a': 1,\n    'a': 2\n}\n")).toBe("d = {\n    'a': 1\n}\n");
  });

  it("offers no fix for entries with comments or spanning lines", () => {
    const commented = findingsOf("{'a': 1, 'a': 2  # c\n}");
    expect(commented).toHaveLength(2);
    expect(commented[1]?.changes).toBeNull();
    const multiline = findingsOf("{'a': 1, 'a': [\n    2,\n]}");
    expect(multiline).toHaveLength(2);
    expect(multiline[1]?.changes).toBeNull();
  });
});

const PATH = "/p/a.py";
const ctx: EditorDocContext = {
  doc: 7,
  path: PATH,
  language: "python",
  uiMode: "Python",
  readOnly: false,
  virtual: false,
};
const FACTS: PythonFacts = { classes: [], suppressions: [], shadowings: [] };
const ok = (data: PythonFacts = FACTS) => ({ status: "ok" as const, data });
const docPythonFacts = vi.spyOn(commands, "docPythonFacts");
const views: EditorView[] = [];

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 3000 });
const profile = (overrides: Record<string, unknown>) =>
  useProject.setState({
    project: null,
    settings: {
      inspections: { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} },
    } as never,
  });

function mount(doc: string, context: EditorDocContext = ctx) {
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      extensions: [python, lspDoc.of(context), pythonDuplicateDictKeysExtension(context)],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

beforeEach(() => {
  docPythonFacts.mockReset().mockResolvedValue(ok());
  useProject.setState({ project: null, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, PYTHON_DUPLICATE_DICT_KEYS_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the duplicate dictionary keys inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("d = {'a': 1, 'a': 2}\n");
    await reported(2);
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 5 }, end: { line: 0, col: 8 } },
        severity: "warning",
        message: "Dictionary contains duplicate keys `a`",
        source: "Python",
        code: ID,
      },
      {
        range: { start: { line: 0, col: 13 }, end: { line: 0, col: 16 } },
        severity: "warning",
        message: "Dictionary contains duplicate keys `a`",
        source: "Python",
        code: ID,
      },
    ]);
  });

  it("reports dict() calls without a quick fix", async () => {
    const view = mount("dict(a=1, a=2)\n");
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 0, col: 5 }, end: { line: 0, col: 6 } },
        message: "Dictionary contains duplicate keys `a`",
        code: ID,
      },
      {
        range: { start: { line: 0, col: 10 }, end: { line: 0, col: 11 } },
        message: "Dictionary contains duplicate keys `a`",
        code: ID,
      },
    ]);
    expect(contributedQuickFixes(view, 5, 6)).toEqual([]);
    view.dispatch({ selection: { anchor: 5 } });
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("removes a duplicate entry from the quick fix and intention", async () => {
    const view = mount("d = {'a': 1, 'a': 2, 'b': 3}\n");
    await reported(2);
    view.dispatch({ selection: { anchor: 14 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Remove this key"]);
    const fixes = contributedQuickFixes(view, 13, 16);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ label: "Remove this key", quickFix: true });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("d = {'a': 1, 'b': 3}\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  });

  it("does not apply a stale fix after the document changes", async () => {
    const view = mount("d = {'a': 1, 'a': 2}\n");
    await reported(2);
    const [stale] = contributedQuickFixes(view, 13, 16);
    expect(stale).toMatchObject({ label: "Remove this key", quickFix: true });
    view.dispatch({ changes: { from: 18, to: 19, insert: "3" } });
    expect(contributedQuickFixes(view, 13, 16)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("d = {'a': 1, 'a': 3}\n");
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    profile({ [ID]: { enabled: false } });
    mount("d = {'a': 1, 'a': 2}\n");
    await wait(500);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    useProject.setState({ settings: null });
    await reported(2);
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    profile({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }, { severity: "error" }]), {
      timeout: 3000,
    });
    profile({ [ID]: { enabled: false } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  });

  it("drops findings covered by a PyDictDuplicateKeys noinspection comment", async () => {
    docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        shadowings: [],
        suppressions: [
          { ids: ["PyDictDuplicateKeys"], range: { start: { line: 0, col: 0 }, end: { line: 0, col: 17 } } },
        ],
      }),
    );
    mount("d = {'a': 1, 'a': 2}\ne = {'b': 1, 'b': 2}\n");
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 1, col: 5 }, end: { line: 1, col: 8 } }, code: ID },
      { range: { start: { line: 1, col: 13 }, end: { line: 1, col: 16 } }, code: ID },
    ]);
  });

  it("installs for editable, non-virtual Python documents only", () => {
    expect(pythonDuplicateDictKeysExtension({ ...ctx, language: "typescript" })).toEqual([]);
    expect(pythonDuplicateDictKeysExtension({ ...ctx, virtual: true })).toEqual([]);
    expect(pythonDuplicateDictKeysExtension({ ...ctx, readOnly: true })).toEqual([]);
    expect(pythonDuplicateDictKeysExtension({ ...ctx, doc: -1 })).toEqual([]);
    expect(pythonDuplicateDictKeysExtension(ctx)).not.toEqual([]);
  });
});
