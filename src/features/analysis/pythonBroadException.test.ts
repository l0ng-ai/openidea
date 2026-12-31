import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import { PYTHON_BROAD_EXCEPTION_INSPECTION as ID, PYTHON_BROAD_EXCEPTION_PRODUCER } from "@/platform/inspections";
import { commands, type PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { broadExceptionFindings, pythonBroadExceptionExtension } from "./pythonBroadException";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));
const check = (source: string) => broadExceptionFindings(stateOf(source)).map(({ from, to }) => source.slice(from, to));

describe("broadExceptionFindings", () => {
  it.each([
    ["a bare except", "try:\n    x\nexcept:\n    pass\n", ["except"]],
    ["except Exception", "try:\n    x\nexcept Exception:\n    pass\n", ["Exception"]],
    ["except BaseException", "try:\n    x\nexcept BaseException:\n    pass\n", ["BaseException"]],
    ["a one-line try statement", "try: x\nexcept Exception: pass\n", ["Exception"]],
    [
      "an except before else and finally",
      "try:\n    x\nexcept Exception:\n    pass\nelse:\n    y\nfinally:\n    z\n",
      ["Exception"],
    ],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual(expected);
  });

  it("reports the except keyword for a bare clause and the name for Exception clauses", () => {
    expect(broadExceptionFindings(stateOf("try:\n    x\nexcept:\n    pass\n"))).toEqual([{ from: 11, to: 17 }]);
    expect(broadExceptionFindings(stateOf("try:\n    x\nexcept Exception:\n    pass\n"))).toEqual([
      { from: 18, to: 27 },
    ]);
    expect(broadExceptionFindings(stateOf("try:\n    x\nexcept BaseException as e:\n    pass\n"))).toEqual([
      { from: 18, to: 31 },
    ]);
  });

  it("reports Exception clauses whose as target is unused", () => {
    expect(check("try:\n    x\nexcept Exception as e:\n    pass\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept BaseException as error:\n    pass\n")).toEqual(["BaseException"]);
  });

  it("keeps Exception clauses whose as target is used", () => {
    expect(check("try:\n    x\nexcept Exception as e:\n    print(e)\n")).toEqual([]);
    expect(check("try:\n    x\nexcept Exception as e:\n    e.args\n")).toEqual([]);
    expect(check("try:\n    x\nexcept Exception as e:\n    if c:\n        log(e)\n")).toEqual([]);
    expect(check("try:\n    x\nexcept Exception as e:\n    def report():\n        return e\n")).toEqual([]);
    expect(check("try:\n    x\nexcept Exception as e:\n    messages.append(str(e))\n")).toEqual([]);
    expect(check("try:\n    x\nexcept BaseException as e:\n    print(e)\n")).toEqual([]);
  });

  it("does not count rebinding the target as a use", () => {
    expect(check("try:\n    x\nexcept Exception as e:\n    e = 1\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    (e := 1)\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    def e():\n        pass\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    class e:\n        pass\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    for e in xs:\n        pass\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    with ctx() as e:\n        pass\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    import m as e\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    def f(e):\n        pass\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    lambda e: 1\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    print(e=1)\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    print(obj.e)\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept Exception as e:\n    [x for e in xs]\n")).toEqual(["Exception"]);
  });

  it("skips Exception and BaseException bound or imported in the file", () => {
    expect(check("class Exception:\n    pass\ntry:\n    x\nexcept Exception:\n    pass\n")).toEqual([]);
    expect(check("def BaseException():\n    pass\ntry:\n    x\nexcept BaseException:\n    pass\n")).toEqual([]);
    expect(check("Exception = ValueError\ntry:\n    x\nexcept Exception:\n    pass\n")).toEqual([]);
    expect(check("from foo import Exception\ntry:\n    x\nexcept Exception:\n    pass\n")).toEqual([]);
    expect(
      check("from foo import BaseException as BaseException\ntry:\n    x\nexcept BaseException:\n    pass\n"),
    ).toEqual([]);
    expect(check("import Exception\ntry:\n    x\nexcept Exception:\n    pass\n")).toEqual([]);
    expect(check("from . import BaseException\ntry:\n    x\nexcept BaseException:\n    pass\n")).toEqual([]);
    expect(check("try:\n    x\nexcept Exception:\n    pass\nclass Exception:\n    pass\n")).toEqual([]);
  });

  it("skips qualified, tuple, parenthesized, aliased and other exception names", () => {
    expect(check("try:\n    x\nexcept ValueError:\n    pass\n")).toEqual([]);
    expect(check("try:\n    x\nexcept (Exception, ValueError):\n    pass\n")).toEqual([]);
    expect(check("try:\n    x\nexcept builtins.Exception:\n    pass\n")).toEqual([]);
    expect(check("import builtins\ntry:\n    x\nexcept builtins.BaseException:\n    pass\n")).toEqual([]);
    expect(check("try:\n    x\nexcept (Exception):\n    pass\n")).toEqual([]);
    expect(check("E = Exception\ntry:\n    x\nexcept E:\n    pass\n")).toEqual([]);
    expect(check("try:\n    x\nexcept MyException as e:\n    pass\n")).toEqual([]);
  });

  it("skips except* clauses", () => {
    expect(check("try:\n    x\nexcept* Exception:\n    pass\n")).toEqual([]);
    expect(check("try:\n    x\nexcept* BaseException as e:\n    pass\n")).toEqual([]);
    expect(check("try:\n    x\nexcept* ValueError:\n    pass\n")).toEqual([]);
  });

  it("skips clauses that re-raise directly", () => {
    expect(check("try:\n    x\nexcept:\n    raise\n")).toEqual([]);
    expect(check("try:\n    x\nexcept Exception:\n    raise\n")).toEqual([]);
    expect(check("try:\n    x\nexcept BaseException as e:\n    raise\n")).toEqual([]);
    expect(check("try:\n    x\nexcept Exception:\n    pass; raise\n")).toEqual([]);
    expect(check("try:\n    x\nexcept Exception as e:\n    raise e\n")).toEqual([]);
  });

  it("does not skip a nested raise", () => {
    expect(check("try:\n    x\nexcept Exception:\n    if c:\n        raise\n")).toEqual(["Exception"]);
    expect(check("try:\n    x\nexcept:\n    for x in xs:\n        raise\n")).toEqual(["except"]);
    expect(
      check("try:\n    x\nexcept Exception:\n    try:\n        y\n    except ValueError:\n        raise\n"),
    ).toEqual(["Exception"]);
  });

  it("reports multiple clauses in source order", () => {
    const source = "try:\n    x\nexcept ValueError:\n    pass\nexcept Exception:\n    pass\nexcept:\n    pass\n";
    expect(check(source)).toEqual(["Exception", "except"]);
  });

  it("checks nested try statements", () => {
    const source = "try:\n    x\nexcept Exception:\n    try:\n        y\n    except:\n        pass\n";
    expect(check(source)).toEqual(["Exception", "except"]);
  });

  it("skips incomplete clauses", () => {
    expect(check("try:\n    x\nexcept Exception\n")).toEqual([]);
    expect(check("try:\n    x\nexcept\n")).toEqual([]);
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
      extensions: [python, lspDoc.of(context), pythonBroadExceptionExtension(context)],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

function close(view: EditorView) {
  views.splice(views.indexOf(view), 1);
  view.destroy();
}

beforeEach(() => {
  docPythonFacts.mockReset().mockResolvedValue(ok());
  useProject.setState({ project: null, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, PYTHON_BROAD_EXCEPTION_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the overly broad except clause inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("try:\n    x\nexcept:\n    pass\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 2, col: 0 }, end: { line: 2, col: 6 } },
        severity: "info",
        message: "Too broad exception clause",
        source: "Python",
        code: ID,
      },
    ]);
  });

  it("reports Exception on the exception name", async () => {
    mount("try:\n    x\nexcept Exception:\n    pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 2, col: 7 }, end: { line: 2, col: 16 } },
        severity: "info",
        message: "Too broad exception clause",
        source: "Python",
        code: ID,
      },
    ]);
  });

  it("offers no quick fix", async () => {
    const view = mount("try:\n    x\nexcept:\n    pass\n");
    await reported();
    expect(contributedQuickFixes(view, 11, 17)).toEqual([]);
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    profile({ [ID]: { enabled: false } });
    mount("try:\n    x\nexcept:\n    pass\n");
    await wait(500);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    useProject.setState({ settings: null });
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    profile({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 3000 });
    profile({ [ID]: { enabled: false } });
    await wait(20);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("drops findings covered by a PyBroadException noinspection comment", async () => {
    docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        shadowings: [],
        suppressions: [
          {
            ids: ["PyBroadException"],
            range: { start: { line: 2, col: 0 }, end: { line: 3, col: 8 } },
          },
        ],
      }),
    );
    mount("try:\n    x\nexcept:\n    pass\ntry:\n    x\nexcept Exception:\n    pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 6, col: 7 }, end: { line: 6, col: 16 } }, code: ID },
    ]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const source = "try:\n    x\nexcept Exception:\n    pass\n";
    const at = source.indexOf("Exception");
    const view = mount(source);
    await reported();
    view.dispatch({ changes: { from: at, to: at + "Exception".length, insert: "ValueError" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
    view.dispatch({ changes: { from: at, to: at + "ValueError".length, insert: "Exception" } });
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Too broad exception clause", code: ID }]);
  });

  it("drops a stale facts reply when the document changes while it is pending", async () => {
    let resolveFirst!: (value: { status: "ok"; data: PythonFacts }) => void;
    docPythonFacts.mockImplementationOnce(
      () => new Promise<{ status: "ok"; data: PythonFacts }>((resolve) => (resolveFirst = resolve)),
    );
    const view = mount("try:\n    x\nexcept Exception:\n    pass\n");
    await vi.waitFor(() => expect(docPythonFacts).toHaveBeenCalledTimes(1), { timeout: 3000 });
    view.dispatch({ changes: { from: 0, to: 0, insert: "# x\n" } });
    resolveFirst(ok());
    await wait(20);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await reported();
    expect(docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("try:\n    x\nexcept:\n    pass\n");
    await reported();
    view.dispatch({ changes: { from: 0, to: 0, insert: "\n" } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(500);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("only applies to editable, non-virtual Python documents", () => {
    expect(pythonBroadExceptionExtension({ ...ctx, language: "typescript" })).toEqual([]);
    expect(pythonBroadExceptionExtension({ ...ctx, virtual: true })).toEqual([]);
    expect(pythonBroadExceptionExtension({ ...ctx, readOnly: true })).toEqual([]);
    expect(pythonBroadExceptionExtension({ ...ctx, doc: -1 })).toEqual([]);
    expect(pythonBroadExceptionExtension(ctx)).not.toEqual([]);
  });
});
