import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { TreeCursor } from "@lezer/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import {
  PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION,
  PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_PRODUCER,
} from "@/platform/inspections";
import { commands, type PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { methodFirstArgFindings, pythonMethodFirstArgAssignmentExtension } from "./pythonMethodFirstArgAssignment";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const stateOf = (text: string) => completedSyntaxState(EditorState.create({ doc: text, extensions: [python] }));
const namesOf = (text: string) => methodFirstArgFindings(stateOf(text)).map((f) => f.name);

const JETBRAINS_FIRST_ARGS = `def self():  # ok
  pass
self = 1 # ok
class A:
  def foo(self, a):
    (self, (a, b)) = 1, ((22, 23))        # report 'self'
    if 1:
      a = {}
      self = 23                            # report 'self'
      for (self, a) in []:                 # report 'self'
        pass
    def boo():
      self = 1                             # report 'self'
    def moo(self):
      def inner_moo():
        self =1                            # report 'self'
    def self():                            # report 'self'
      pass
    class self:                            # report 'self'
      pass
  @classmethod
  def qoo(cls):
    cls = 1                                # report 'cls'
  @staticmethod
  def stat(first):
    first = 1 # ok
`;

describe("methodFirstArgFindings", () => {
  it("matches PyCharm's test data", () => {
    const state = stateOf(JETBRAINS_FIRST_ARGS);
    const findings = methodFirstArgFindings(state);
    expect(findings.map((f) => [f.name, f.from, f.to])).toEqual([
      ["self", 73, 77],
      ["self", 155, 159],
      ["self", 219, 223],
      ["self", 301, 305],
      ["self", 404, 408],
      ["self", 463, 467],
      ["self", 535, 539],
      ["cls", 630, 633],
    ]);
    for (const finding of findings) expect(state.sliceDoc(finding.from, finding.to)).toBe(finding.name);
  });

  it("reports plain, augmented and annotated assignments and for targets", () => {
    const text = `class A:
  def foo(self):
    self = 1
    self += 2
    self -= 3
    self: int = 4
    self: str
    for self in xs:
      pass
    for (self, a) in xs:
      pass
`;
    expect(namesOf(text)).toEqual(["self", "self", "self", "self", "self", "self", "self"]);
    expect(namesOf("class A:\n  def foo(this):\n    this = 1\n")).toEqual(["this"]);
    expect(namesOf("class A:\n  async def foo(self):\n    async for self in xs:\n      pass\n")).toEqual(["self"]);
  });

  it("flattens tuple, list, parenthesized and starred targets", () => {
    const text = `class A:
  def foo(self):
    (self, (a, b)) = 1, 2
    [a, self] = 1, 2
    (self) = 1
    self, a = 1, 2
    *self, a = xs
    (*self, a) = xs
`;
    expect(namesOf(text)).toEqual(["self", "self", "self", "self", "self", "self"]);
  });

  it("ignores attribute and subscript targets", () => {
    const text = `class A:
  def foo(self):
    self.x = 1
    self[0] = 2
    self.x += 1
    self[0] += 2
    self.x: int = 3
    (self.x, a) = 1, 2
    for self.x in xs:
      pass
    for self[0] in xs:
      pass
`;
    expect(namesOf(text)).toEqual([]);
    expect(namesOf("class A:\n  def foo(self):\n    (self.x, self) = 1, 2\n")).toEqual(["self"]);
  });

  it("handles chained and annotated assignments", () => {
    expect(namesOf("class A:\n  def foo(self):\n    self = a = 1\n")).toEqual(["self"]);
    expect(namesOf("class A:\n  def foo(self):\n    a = self = 1\n")).toEqual(["self"]);
    expect(namesOf("class A:\n  def foo(self):\n    a = b = self\n")).toEqual([]);
    expect(namesOf('class A:\n  def foo(self):\n    self: "Foo" = 1\n')).toEqual(["self"]);
  });

  it("checks classmethods but skips staticmethods and only plain @staticmethod decorators", () => {
    const text = `class A:
  @classmethod
  def a(cls):
    cls = 1
  @staticmethod
  def b(self):
    self = 2
  @foo
  @staticmethod
  def c(self):
    self = 3
  @staticmethod()  # not plain
  def d(self):
    self = 4
  @builtins.staticmethod
  def e(self):
    self = 5
`;
    expect(namesOf(text)).toEqual(["cls", "self", "self"]);
    expect(namesOf("class A:\n  @staticmethod  # keep\n  def b(self):\n    self = 1\n")).toEqual([]);
    expect(
      namesOf(`class A:
  def foo(self):
    @staticmethod
    def bar(self):
      self = 1
`),
    ).toEqual(["self"]);
  });

  it("climbs out of nested functions to the enclosing method", () => {
    const text = `class A:
  def foo(self):
    def boo():
      self = 1
    def moo(self):
      def inner_moo():
        self = 2
    def other(x):
      x = 3
    return
`;
    expect(namesOf(text)).toEqual(["self", "self"]);
  });

  it("checks nested function and class names against the first parameter", () => {
    const text = `class A:
  def foo(self):
    def self():
      pass
    def other():
      pass
    class self:
      pass
    class Other:
      pass
    @dec
    def self():
      pass
    @dec
    class self:
      pass
    async def self():
      pass
`;
    expect(namesOf(text)).toEqual(["self", "self", "self", "self", "self"]);
    expect(namesOf("class A:\n  def self(self):\n    pass\n")).toEqual([]);
    expect(namesOf("class A:\n  @dec\n  def self(self):\n    pass\n")).toEqual([]);
    expect(namesOf("class A:\n  def self(self):\n    self = 1\n")).toEqual(["self"]);
    expect(namesOf("class self:\n  pass\n")).toEqual([]);
    expect(namesOf("class A:\n  class self:\n    pass\n")).toEqual([]);
  });

  it("stops at class boundaries", () => {
    const text = `class A:
  def foo(self):
    class B:
      self = 1
    class C:
      def bar():
        self = 2
      def baz(other):
        self = 3
      def qux(self):
        self = 4
    return
class D:
  self = 5
`;
    expect(namesOf(text)).toEqual(["self"]);
    expect(
      namesOf(`class A:
  def foo(cls):
    class C:
      def bar(other):
        cls = 1
`),
    ).toEqual([]);
    expect(
      namesOf(`class A:
  def foo(cls):
    class C:
      def bar(self):
        self = 1
`),
    ).toEqual(["self"]);
  });

  it("ignores module-level code and functions that are not methods", () => {
    const text = `self = 1
def foo(self):
  self = 2
  def bar():
    self = 3
  class C:
    def baz(self):
      self = 4
`;
    expect(namesOf(text)).toEqual(["self"]);
  });

  it("uses the first named parameter, skipping *args, **kwargs, bare * and /", () => {
    expect(namesOf("class A:\n  def f(self: Foo = 1, a=2):\n    self = 1\n")).toEqual(["self"]);
    expect(namesOf("class A:\n  def f(self, /, a):\n    self = 1\n")).toEqual(["self"]);
    expect(namesOf("class A:\n  def f(self, *args, **kwargs):\n    self = 1\n")).toEqual(["self"]);
    expect(namesOf("class A:\n  def f(*args):\n    args = 1\n")).toEqual([]);
    expect(namesOf("class A:\n  def f(*args, self):\n    self = 1\n")).toEqual([]);
    expect(namesOf("class A:\n  def f(**kwargs):\n    kwargs = 1\n")).toEqual([]);
    expect(namesOf("class A:\n  def f(*, self):\n    self = 1\n")).toEqual([]);
    expect(namesOf("class A:\n  def f(/, self):\n    self = 1\n")).toEqual([]);
    expect(namesOf("class A:\n  def f():\n    self = 1\n")).toEqual([]);
    expect(namesOf("class A:\n  def f[T](self):\n    self = 1\n")).toEqual(["self"]);
    expect(namesOf("class A:\n  def f(\n    # comment\n    self, # trailing\n  ):\n    self = 1\n")).toEqual(["self"]);
  });

  it("ignores with, except, walrus, comprehension and match bindings", () => {
    const text = `class A:
  def foo(self):
    with ctx() as self:
      pass
    try:
      pass
    except E as self:
      pass
    x = (self := 1)
    y = [self for self in xs]
    match z:
      case self:
        pass
    del self
`;
    expect(namesOf(text)).toEqual([]);
  });

  it("skips statements with syntax errors", () => {
    expect(namesOf("class A:\n  def foo(self):\n    self = \n")).toEqual([]);
    expect(namesOf("class A:\n  def foo(self):\n    self = (\n")).toEqual([]);
    expect(namesOf("class A:\n  def foo(self):\n    self: = 1\n")).toEqual([]);
    expect(namesOf("class A:\n  def foo(self):\n    for self in :\n      pass\n")).toEqual([]);
  });

  it("skips malformed statements outside methods", () => {
    expect(namesOf("self = \n")).toEqual([]);
    expect(namesOf("def foo(self):\n  self = (\n")).toEqual([]);
  });

  it("does not walk statement subtrees outside methods", () => {
    const body = Array.from({ length: 200 }, (_, i) => `    x${i} = ${i}`).join("\n");
    const state = stateOf(`self = 1
def foo(self):
  self = 2
  for i in xs:
${body}
class A:
  self = 3
  def bar(self):
    self = 4
`);
    const iterate = vi.spyOn(TreeCursor.prototype, "iterate");
    try {
      expect(methodFirstArgFindings(state).map((f) => f.name)).toEqual(["self"]);
      expect(iterate.mock.contexts.map((cursor) => (cursor as TreeCursor).name)).toEqual(["AssignStatement"]);
    } finally {
      iterate.mockRestore();
    }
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
      extensions: [python, lspDoc.of(context), pythonMethodFirstArgAssignmentExtension(context)],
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
  setFileDiagnostics(PATH, PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the method first argument assignment inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("class A:\n  def foo(self):\n    self = 1\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 2, col: 4 }, end: { line: 2, col: 8 } },
        severity: "warning",
        message: "Method's parameter 'self' reassigned",
        source: "Python",
        code: PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION,
      },
    ]);
  });

  it("reports classmethod parameters and nested definition names", async () => {
    const doc = `class A:
  @classmethod
  def foo(cls):
    cls = 1
    def cls():
      pass
`;
    mount(doc);
    await reported(2);
    expect(diagnosticsFor(PATH).map((d) => [d.message, d.range.start.line, d.range.start.col])).toEqual([
      ["Method's parameter 'cls' reassigned", 3, 4],
      ["Method's parameter 'cls' reassigned", 4, 8],
    ]);
  });

  it("reports nothing when the inspection is disabled, then runs when it is enabled", async () => {
    profile({ [PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION]: { enabled: false } });
    mount("class A:\n  def foo(self):\n    self = 1\n");
    await wait(500);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    useProject.setState({ settings: null });
    await reported();
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("clears published diagnostics when the inspection is turned off", async () => {
    const view = mount("class A:\n  def foo(self):\n    self = 1\n");
    await reported();
    profile({ [PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION]: { enabled: false } });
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
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: expect.stringContaining("'self'") }]);
  });

  it("applies the profile's severity to its diagnostics", async () => {
    profile({ [PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION]: { severity: "error" } });
    mount("class A:\n  def foo(self):\n    self = 1\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 3000 });
  });

  it("drops findings covered by a PyMethodFirstArgAssignment noinspection comment", async () => {
    docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        suppressions: [
          {
            ids: ["PyMethodFirstArgAssignment"],
            range: { start: { line: 2, col: 0 }, end: { line: 3, col: 0 } },
          },
        ],
        shadowings: [],
      }),
    );
    mount("class A:\n  def foo(self):\n    self = 1\n    self = 2\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ range: { start: { line: 3, col: 4 } } }]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("class A:\n  def foo(self):\n    self = 1\n");
    await reported();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "class A:\n  def foo(cls):\n    cls = 1\n" },
    });
    expect(diagnosticsFor(PATH)[0]?.message).toContain("'self'");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)[0]?.message).toContain("'cls'"), { timeout: 3000 });
    expect(docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("drops a stale facts reply when the document changes while it is pending", async () => {
    let resolveFirst!: (value: { status: "ok"; data: PythonFacts }) => void;
    docPythonFacts.mockImplementationOnce(
      () => new Promise<{ status: "ok"; data: PythonFacts }>((resolve) => (resolveFirst = resolve)),
    );
    const view = mount("class A:\n  def foo(self):\n    self = 1\n");
    await vi.waitFor(() => expect(docPythonFacts).toHaveBeenCalledTimes(1), { timeout: 3000 });
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "class A:\n  def foo(cls):\n    cls = 1\n" },
    });
    resolveFirst(ok());
    await wait(20);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)[0]?.message).toContain("'cls'"), { timeout: 3000 });
    expect(docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("class A:\n  def foo(self):\n    self = 1\n");
    await reported();
    view.dispatch({ changes: { from: 0, to: 0, insert: "\n" } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(500);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("only applies to editable, non-virtual Python documents", () => {
    expect(pythonMethodFirstArgAssignmentExtension({ ...ctx, language: "typescript" })).toEqual([]);
    expect(pythonMethodFirstArgAssignmentExtension({ ...ctx, virtual: true })).toEqual([]);
    expect(pythonMethodFirstArgAssignmentExtension({ ...ctx, readOnly: true })).toEqual([]);
    expect(pythonMethodFirstArgAssignmentExtension({ ...ctx, doc: -1 })).toEqual([]);
    expect(pythonMethodFirstArgAssignmentExtension(ctx)).not.toEqual([]);
  });
});
