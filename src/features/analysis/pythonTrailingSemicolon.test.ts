import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { PYTHON_TRAILING_SEMICOLON_INSPECTION } from "@/platform/inspections";
import type { commands, PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { pythonTrailingSemicolonExtension, trailingSemicolonFindings } from "./pythonTrailingSemicolon";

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

const ctx: EditorDocContext = {
  doc: 3,
  path: PATH,
  language: "python",
  uiMode: "Python",
  readOnly: false,
  virtual: false,
};

/** `doc` after removing every reported semicolon. */
function fixed(doc: string): string {
  const state = completedSyntaxState(EditorState.create({ doc, extensions: [python] }));
  const changes = trailingSemicolonFindings(state).map(({ start, to }) => ({ from: start, to }));
  return state.update({ changes }).state.doc.toString();
}

describe("trailingSemicolonFindings", () => {
  it.each([
    ["an assignment", "x = 1;\n", "x = 1\n"],
    ["the last line without a line break", "x = 1;", "x = 1"],
    ["the last of several statements", "a = 1; b = 2;\n", "a = 1; b = 2\n"],
    ["a space before it", "x = 1 ;\n", "x = 1\n"],
    ["a comment after it", "x = 1;  # one\n", "x = 1  # one\n"],
    ["a comment right after it", "x = 1;# one\n", "x = 1# one\n"],
    ["spaces after it", "x = 1;  \ny = 2\n", "x = 1  \ny = 2\n"],
    ["a semicolon on a continuation line", "x = 1 \\\n  ;", "x = 1"],
    ["a value over several lines", "x = [\n    1,\n];\n", "x = [\n    1,\n]\n"],
    ["statements in blocks", "def f():\n    a();\n    return 1;\n", "def f():\n    a()\n    return 1\n"],
    ["one-line blocks", "if x: a(); b();\nelse: pass;\n", "if x: a(); b()\nelse: pass\n"],
    ["imports and keywords", "import os;\nglobal x;\nraise;\n", "import os\nglobal x\nraise\n"],
    ["a yield without a value", "def f():\n    yield;\n", "def f():\n    yield\n"],
    ["a yield used as a value", "def f():\n    x = yield;\n", "def f():\n    x = yield\n"],
    ["a yield and a space", "def f():\n    yield ;\n", "def f():\n    yield\n"],
    ["a yield and a line continuation", "def f():\n    yield \\\n  ;", "def f():\n    yield"],
    ["CRLF line breaks", "x = 1;\r\ny = 2;\r\n", "x = 1\ny = 2\n"],
  ])("removes the semicolon after %s", (_name, doc, expected) => {
    expect(fixed(doc)).toBe(expected);
  });

  it.each([
    ["between statements", "a = 1; b = 2\n"],
    ["in a string", 'x = "a;"\n'],
    ["at the end of a line of a string", 'x = """\nselect 1;\n"""\n'],
    ["in a comment", "x = 1  # a;\n"],
    ["before a line continuation", "a = 1; \\\nb = 2\n"],
    ["with no statement before it", ";\n"],
    ["twice in a row, a syntax error", "x = 1;;\n"],
    ["after an unfinished statement", "x = (1;\n"],
    ["typed instead of a comma", "x = [1;\n2]\n"],
    ["after an unfinished yield from", "def f():\n    yield from;\n"],
  ])("leaves a semicolon %s", (_name, doc) => {
    expect(fixed(doc)).toBe(doc);
  });

  it("removes a semicolon inside a function of a script with cells", () => {
    expect(fixed("# %%\ndef f():\n    g();\n")).toBe("# %%\ndef f():\n    g()\n");
  });

  it.each(["# %%", "#%% Plot", "# In[3]:", "# In[ ]:"])(
    "leaves a semicolon that hides the output of a cell after %s",
    (marker) => {
      expect(fixed(`${marker}\nx = 1;\nplt.plot(x);\n`)).toBe(`${marker}\nx = 1\nplt.plot(x);\n`);
    },
  );

  it("does not take other comments for cells", () => {
    expect(fixed("# 100%% sure\n# In [the] end\nplt.plot(x);\n")).toBe("# 100%% sure\n# In [the] end\nplt.plot(x)\n");
  });
});

describe("the inspection in the editor", () => {
  const views: EditorView[] = [];
  const mount = (doc: string, readOnly = false) => {
    const extensions = [python, pythonTrailingSemicolonExtension(ctx), EditorState.readOnly.of(readOnly)];
    const view = new EditorView({ state: completedSyntaxState(EditorState.create({ doc, extensions })) });
    views.push(view);
    return view;
  };
  const reported = (count: number) =>
    vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });

  beforeEach(() => {
    ipc.isTauri.mockReturnValue(true);
    ipc.docPythonFacts.mockReset().mockResolvedValue(ok(EMPTY));
    useProject.setState({ settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    useProject.setState({ settings: null });
  });

  it("reports the semicolon and removes it with the quick fix", async () => {
    const view = mount("x = 1 ;\n");
    await reported(1);
    expect(diagnosticsFor(PATH)[0]).toMatchObject({
      severity: "warning",
      source: "Python",
      message: "Trailing semicolon in the statement",
      code: PYTHON_TRAILING_SEMICOLON_INSPECTION,
      range: { start: { line: 0, col: 6 }, end: { line: 0, col: 7 } },
    });
    expect(contributedQuickFixes(view, 2, 2)).toEqual([]);
    // The caret after the semicolon, at the end of the line.
    view.dispatch({ selection: { anchor: 7 } });
    const offered = contributedIntentions(view);
    expect(offered.map((intention) => intention.label)).toEqual(["Remove trailing semicolon"]);
    offered[0]!.run();
    expect(view.state.doc.toString()).toBe("x = 1\n");
    await reported(0);
  });

  it("fixes only the semicolon at the caret", async () => {
    const view = mount("x = 1;\ny = 2;\n");
    await reported(2);
    const quick = contributedQuickFixes(view, 12, 13);
    expect(quick).toHaveLength(1);
    quick[0]!.run();
    expect(view.state.doc.toString()).toBe("x = 1;\ny = 2\n");
  });

  it("does nothing when the document changed after the fix was offered", async () => {
    const view = mount("x = 1;\n");
    await reported(1);
    const [fix] = contributedQuickFixes(view, 5, 6);
    view.dispatch({ changes: { from: 0, insert: "yy" } });
    fix!.run();
    expect(view.state.doc.toString()).toBe("yyx = 1;\n");
  });

  it("follows a noinspection comment above the line", async () => {
    // The backend's range is the first statement below the comment, without a semicolon.
    const range = { start: { line: 1, col: 0 }, end: { line: 1, col: 5 } };
    ipc.docPythonFacts.mockResolvedValue(ok({ ...EMPTY, suppressions: [{ ids: ["PyTrailingSemicolon"], range }] }));
    const doc = "# noinspection PyTrailingSemicolon\na = 1; b = 2 ;\ny = 2;\n";
    const view = mount(doc);
    await reported(1);
    expect(diagnosticsFor(PATH)[0]!.range.start.line).toBe(2);
    const at = doc.indexOf(" ;") + 1;
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);
  });

  it("turns off with the inspection profile", async () => {
    const view = mount("x = 1;\n");
    await reported(1);
    const off = { [PYTHON_TRAILING_SEMICOLON_INSPECTION]: { enabled: false } };
    useProject.setState({
      settings: {
        inspections: { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} },
      } as never,
    });
    await reported(0);
    expect(contributedQuickFixes(view, 5, 6)).toEqual([]);
  });

  it("offers no fix in a read-only view", async () => {
    const view = mount("x = 1;\n", true);
    await reported(1);
    expect(contributedQuickFixes(view, 5, 6)).toEqual([]);
  });
});
