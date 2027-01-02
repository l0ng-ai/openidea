import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { TreeCursor } from "@lezer/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import { PYTHON_LOOP_TARGET_INSPECTION, PYTHON_LOOP_TARGET_PRODUCER } from "@/platform/inspections";
import { commands, type PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { loopTargetFindings, pythonLoopTargetInspectionExtension } from "./pythonLoopTargetInspection";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const stateOf = (text: string) => completedSyntaxState(EditorState.create({ doc: text, extensions: [python] }));
const namesOf = (text: string) => loopTargetFindings(stateOf(text)).map((f) => f.name);

describe("loopTargetFindings", () => {
  it("reports an inner for target that repeats an enclosing for target", () => {
    const state = stateOf("for item in a:\n    for item in b:\n        pass\n");
    expect(loopTargetFindings(state)).toEqual([{ name: "item", from: 23, to: 27 }]);
    expect(state.sliceDoc(23, 27)).toBe("item");
  });

  it("reports repeated targets between for and with statements in both directions", () => {
    expect(namesOf("for x in a:\n    with ctx() as x:\n        pass\n")).toEqual(["x"]);
    expect(namesOf("with ctx() as x:\n    for x in a:\n        pass\n")).toEqual(["x"]);
    expect(namesOf("with a() as x:\n    with b() as x:\n        pass\n")).toEqual(["x"]);
  });

  it("handles async for and async with", () => {
    const text = `async def f():
    async for x in a:
        async for x in b:
            pass
    async with c() as y:
        async with d() as y:
            pass
`;
    expect(namesOf(text)).toEqual(["x", "y"]);
  });

  it("flattens tuple and list targets including nested tuples", () => {
    expect(namesOf("for a, b in xs:\n    for b, c in ys:\n        pass\n")).toEqual(["b"]);
    expect(namesOf("for [a, b] in xs:\n    for [b, c] in ys:\n        pass\n")).toEqual(["b"]);
    expect(namesOf("for a, (b, c) in xs:\n    for (c, a), b in ys:\n        pass\n")).toEqual(["c", "a", "b"]);
  });

  it("flattens starred targets", () => {
    expect(namesOf("for *a, b in xs:\n    for *b, c in ys:\n        pass\n")).toEqual(["b"]);
    expect(namesOf("for (a, *b) in xs:\n    for (*b, a) in ys:\n        pass\n")).toEqual(["b", "a"]);
  });

  it("checks every item of a multi-item with statement", () => {
    expect(namesOf("with open(a) as x, open(b) as y:\n    with c() as x, d() as y:\n        pass\n")).toEqual([
      "x",
      "y",
    ]);
  });

  it("reports an inner statement inside an if, try or while block", () => {
    const text = `for x in a:
    if cond:
        for x in b:
            pass
    try:
        while flag:
            with ctx() as x:
                pass
    except Exception:
        pass
`;
    expect(namesOf(text)).toEqual(["x", "x"]);
  });

  it("allows an inner statement in a parent for's else branch", () => {
    expect(namesOf("for x in a:\n    pass\nelse:\n    for x in b:\n        pass\n")).toEqual([]);
    expect(namesOf("for x in a:\n    pass\nelse:\n    for y in b:\n        for x in c:\n            pass\n")).toEqual(
      [],
    );
  });

  it("reports an inner for's else statement that an outer for targets", () => {
    const text = `for x in a:
    for y in b:
        pass
    else:
        for x in c:
            pass
`;
    expect(namesOf(text)).toEqual(["x"]);
  });

  it("treats nested functions, classes and lambdas as separate scopes", () => {
    const text = `for x in a:
    def f():
        for x in b:
            pass
    class C:
        for x in c:
            pass
    g = lambda: [x for x in d]
`;
    expect(namesOf(text)).toEqual([]);
  });

  it("ignores _ and attribute or subscript targets", () => {
    expect(
      namesOf("for _ in a:\n    for _ in b:\n        pass\nwith c() as _:\n    with d() as _:\n        pass\n"),
    ).toEqual([]);
    expect(
      namesOf("for obj.x in a:\n    for obj.x in b:\n        pass\nfor d[0] in a:\n    for d[0] in b:\n        pass\n"),
    ).toEqual([]);
    expect(namesOf("for f() in xs:\n    for f() in ys:\n        pass\n")).toEqual([]);
  });

  it("reports the bound name of a tuple whose other target is an attribute", () => {
    expect(namesOf("for (a, obj.x) in xs:\n    for (a, obj.x) in ys:\n        pass\n")).toEqual(["a"]);
  });

  it("does not report sibling loops or with statements", () => {
    const text = `for x in a:
    pass
for x in b:
    pass
with a() as y:
    pass
with b() as y:
    pass
`;
    expect(namesOf(text)).toEqual([]);
  });

  it("reports each nested level that repeats a name, in source order", () => {
    expect(namesOf("for i in a:\n    for i in b:\n        for i in c:\n            pass\n")).toEqual(["i", "i"]);
    expect(namesOf("for a, b in xs:\n    for b, a in ys:\n        pass\n")).toEqual(["b", "a"]);
  });

  it("skips statements with syntax errors", () => {
    expect(namesOf("for x in a:\n    for x in :\n        pass\n")).toEqual([]);
    expect(namesOf("for x in a:\n    for x in b\n        pass\n")).toEqual([]);
    expect(namesOf("with a() as x:\n    with b() as x\n        pass\n")).toEqual([]);
    expect(namesOf("with (a as x, b as y):\n    pass\n")).toEqual([]);
  });

  it("reports a clean inner statement inside an erroring outer body", () => {
    expect(namesOf("for x in a:\n    bad(\n    for x in b:\n        pass\n")).toEqual(["x"]);
  });

  it("does not walk loop bodies with no enclosing loop", () => {
    const body = Array.from({ length: 200 }, (_, i) => `    x${i} = ${i}`).join("\n");
    const state = stateOf(`for i in xs:\n${body}\nwith ctx() as y:\n    pass\n`);
    const iterate = vi.spyOn(TreeCursor.prototype, "iterate");
    try {
      expect(loopTargetFindings(state)).toEqual([]);
      expect(iterate).not.toHaveBeenCalled();
    } finally {
      iterate.mockRestore();
    }
  });

  it("reports nested targets in large loop bodies", () => {
    const body = Array.from({ length: 200 }, (_, i) => `    x${i} = ${i}`).join("\n");
    expect(namesOf(`for i in xs:\n${body}\n    for i in ys:\n        pass\n`)).toEqual(["i"]);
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
      extensions: [python, lspDoc.of(context), pythonLoopTargetInspectionExtension(context)],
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
  setFileDiagnostics(PATH, PYTHON_LOOP_TARGET_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the loop target inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("for x in a:\n    for x in b:\n        pass\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 1, col: 8 }, end: { line: 1, col: 9 } },
        severity: "info",
        message: "Variable `x` is already declared in `for` loop or `with` statement above",
        source: "Python",
        code: PYTHON_LOOP_TARGET_INSPECTION,
      },
    ]);
  });

  it("reports every repeated target of a with statement", async () => {
    mount("with a() as x, b() as y:\n    with c() as x, d() as y:\n        pass\n");
    await reported(2);
    expect(diagnosticsFor(PATH).map((d) => [d.message, d.range.start.line, d.range.start.col])).toEqual([
      ["Variable `x` is already declared in `for` loop or `with` statement above", 1, 16],
      ["Variable `y` is already declared in `for` loop or `with` statement above", 1, 26],
    ]);
  });

  it("reports nothing when the inspection is disabled, then runs when it is enabled", async () => {
    profile({ [PYTHON_LOOP_TARGET_INSPECTION]: { enabled: false } });
    mount("for x in a:\n    for x in b:\n        pass\n");
    await wait(500);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    useProject.setState({ settings: null });
    await reported();
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("clears published diagnostics when the inspection is turned off", async () => {
    const view = mount("for x in a:\n    for x in b:\n        pass\n");
    await reported();
    profile({ [PYTHON_LOOP_TARGET_INSPECTION]: { enabled: false } });
    await wait(20);
    expect(diagnosticsFor(PATH)).toEqual([]);

    // An edit needs fresh facts, so turning the inspection back on asks again.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n" } });
    let resolveFacts!: (value: { status: "ok"; data: PythonFacts }) => void;
    docPythonFacts.mockImplementationOnce(
      () => new Promise<{ status: "ok"; data: PythonFacts }>((resolve) => (resolveFacts = resolve)),
    );
    useProject.setState({ settings: null });
    await vi.waitFor(() => expect(docPythonFacts).toHaveBeenCalledTimes(2), { timeout: 3000 });
    // While the second run waits for facts, the old diagnostics must already be gone.
    expect(diagnosticsFor(PATH)).toEqual([]);
    resolveFacts(ok());
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: expect.stringContaining("`x`") }]);
  });

  it("applies the profile's severity to its diagnostics", async () => {
    profile({ [PYTHON_LOOP_TARGET_INSPECTION]: { severity: "error" } });
    mount("for x in a:\n    for x in b:\n        pass\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 3000 });
  });

  it("drops findings covered by a PyAssignmentToLoopOrWithParameter noinspection comment", async () => {
    docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        shadowings: [],
        suppressions: [
          {
            ids: ["PyAssignmentToLoopOrWithParameter"],
            range: { start: { line: 1, col: 0 }, end: { line: 2, col: 0 } },
          },
        ],
      }),
    );
    mount("for x in a:\n    for x in b:\n        pass\n    for x in c:\n        pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ range: { start: { line: 3, col: 8 } } }]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("for x in a:\n    for x in b:\n        pass\n");
    await reported();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "for y in a:\n    for y in b:\n        pass\n" },
    });
    expect(diagnosticsFor(PATH)[0]?.message).toContain("`x`");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)[0]?.message).toContain("`y`"), { timeout: 3000 });
    expect(docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("drops a stale facts reply when the document changes while it is pending", async () => {
    let resolveFirst!: (value: { status: "ok"; data: PythonFacts }) => void;
    docPythonFacts.mockImplementationOnce(
      () => new Promise<{ status: "ok"; data: PythonFacts }>((resolve) => (resolveFirst = resolve)),
    );
    const view = mount("for x in a:\n    for x in b:\n        pass\n");
    await vi.waitFor(() => expect(docPythonFacts).toHaveBeenCalledTimes(1), { timeout: 3000 });
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "for y in a:\n    for y in b:\n        pass\n" },
    });
    resolveFirst(ok());
    await wait(20);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)[0]?.message).toContain("`y`"), { timeout: 3000 });
    expect(docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("for x in a:\n    for x in b:\n        pass\n");
    await reported();
    view.dispatch({ changes: { from: 0, to: 0, insert: "\n" } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(500);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("only applies to editable, non-virtual Python documents", () => {
    expect(pythonLoopTargetInspectionExtension({ ...ctx, language: "typescript" })).toEqual([]);
    expect(pythonLoopTargetInspectionExtension({ ...ctx, virtual: true })).toEqual([]);
    expect(pythonLoopTargetInspectionExtension({ ...ctx, readOnly: true })).toEqual([]);
    expect(pythonLoopTargetInspectionExtension({ ...ctx, doc: -1 })).toEqual([]);
    expect(pythonLoopTargetInspectionExtension(ctx)).not.toEqual([]);
  });
});
