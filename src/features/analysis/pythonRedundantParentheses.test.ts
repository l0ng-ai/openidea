import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  PYTHON_REDUNDANT_PARENTHESES_INSPECTION as ID,
  PYTHON_REDUNDANT_PARENTHESES_PRODUCER,
} from "@/platform/inspections";
import type { PythonFacts, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import {
  pythonRedundantParenthesesExtension,
  redundantParenthesesFindings,
  type RedundantParenthesesOptions,
} from "./pythonRedundantParentheses";

const hoisted = vi.hoisted(() => ({ tauri: true, docPythonFacts: vi.fn() }));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => hoisted.tauri,
    commands: { ...actual.commands, docPythonFacts: hoisted.docPythonFacts },
  };
});
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));

const { docPythonFacts } = hoisted;
const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const PATH = "/p/a.py";
const DOC = 7;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

/** Each finding as `source -> replacement`, in source order. */
function check(source: string, options: RedundantParenthesesOptions = {}): string[] {
  return redundantParenthesesFindings(stateOf(source), options).map(
    ({ from, to, replacement }) => `${source.slice(from, to)} -> ${replacement}`,
  );
}

describe("redundant parentheses", () => {
  it.each([
    ["x = (1)\n", "(1) -> 1"],
    ["x = (x)\n", "(x) -> x"],
    ['x = ("s")\n', '("s") -> "s"'],
    ["x = (True)\n", "(True) -> True"],
    ["x = (None)\n", "(None) -> None"],
    ["x = (1.5)\n", "(1.5) -> 1.5"],
    ["x = (...)\n", "(...) -> ..."],
    ['x = (f"{a}")\n', '(f"{a}") -> f"{a}"'],
  ])("reports parentheses around a literal or name: %s", (source, expected) => {
    expect(check(source)).toEqual([expected]);
  });

  it("reports the parenthesized range with its replacement", () => {
    expect(redundantParenthesesFindings(stateOf("x = (1)\n"))).toEqual([{ from: 4, to: 7, replacement: "1" }]);
  });

  it("reports nested parentheses as PyCharm does", () => {
    expect(check("x = ((42))\n")).toEqual(["(42) -> 42"]);
    expect(check("x = (((42)))\n")).toEqual(["((42)) -> 42"]);
    expect(check("if ((a)):\n    pass\n")).toEqual(["((a)) -> a"]);
  });

  it("checks if, elif and while conditions", () => {
    expect(check("if (x): pass\n")).toEqual(["(x) -> x"]);
    expect(check("if a:\n    pass\nelif (b):\n    pass\n")).toEqual(["(b) -> b"]);
    expect(check("while (True):\n    pass\n")).toEqual(["(True) -> True"]);
    expect(check("if (a and b):\n    pass\n")).toEqual(["(a and b) -> a and b"]);
    expect(check("if ((True or (False))):\n    pass\n")).toEqual([
      "((True or (False))) -> True or (False)",
      "(False) -> False",
    ]);
  });

  it("skips parenthesized conditions that span lines, but not escaped newlines", () => {
    expect(check("if (A and\n    B and\n    C):\n    pass\n")).toEqual([]);
    expect(check("if (A and\n    B):\n    print\n")).toEqual([]);
    expect(check('if ("\\n"):\n    pass\n')).toEqual(['("\\n") -> "\\n"']);
  });

  it("skips an operand of % only when the option is on", () => {
    expect(check("x = (a) % b\n")).toEqual(["(a) -> a"]);
    expect(check('x = "%s" % (x)\n')).toEqual(["(x) -> x"]);
    expect(check("x = (a) % b\n", { ignorePercOperator: true })).toEqual([]);
    expect(check('x = "%s" % (x)\n', { ignorePercOperator: true })).toEqual([]);
    expect(check("x = (a) + b\n", { ignorePercOperator: true })).toEqual(["(a) -> a"]);
    expect(check("x = '<input>' % (\nevent_id)\n")).toEqual([]);
  });

  it("leaves an integer literal before an attribute alone", () => {
    expect(check("print((45).bit_length())\n")).toEqual([]);
    expect(check("return (s).bit_length()\n")).toEqual(["(s) -> s"]);
    expect(check('print(("2").capitalize())\n')).toEqual(['("2") -> "2"']);
    expect(check("x = (45.0).hex()\n")).toEqual(["(45.0) -> 45.0"]);
    expect(check("x = (45)[0]\n")).toEqual(["(45) -> 45"]);
  });

  it("reports parentheses around return and yield values", () => {
    expect(check("def f():\n    return (x)\n")).toEqual(["(x) -> x"]);
    expect(check("def f():\n    return (x + y)\n")).toEqual(["(x + y) -> x + y"]);
    expect(check("def f():\n    return ((x))\n")).toEqual(["((x)) -> x"]);
    expect(check("def f():\n    return ((x, x))\n")).toEqual(["((x, x)) -> (x, x)"]);
  });

  it("reports parenthesized tuples in return and yield, unless the option ignores them", () => {
    expect(check("def f():\n    return (x, x)\n")).toEqual(["(x, x) -> x, x"]);
    expect(check("def f():\n    yield (1, 2)\n")).toEqual(["(1, 2) -> 1, 2"]);
    expect(check("def f():\n    return (42, *xs)\n")).toEqual(["(42, *xs) -> 42, *xs"]);
    expect(check("def f():\n    yield (42, *xs)\n")).toEqual(["(42, *xs) -> 42, *xs"]);
    expect(check("def f():\n    return (x, x)\n", { ignoreTupleInReturn: true })).toEqual([]);
    expect(check("def f():\n    yield (1, 2)\n", { ignoreTupleInReturn: true })).toEqual([]);
    expect(check("def f():\n    return (((x, x)))\n", { ignoreTupleInReturn: true })).toEqual([]);
    expect(check("def f():\n    return (x)\n", { ignoreTupleInReturn: true })).toEqual(["(x) -> x"]);
    expect(check("x = (1, 2)\n")).toEqual([]);
    expect(check("def f():\n    return (\n        x,\n        y,\n    )\n")).toEqual([]);
  });

  it("keeps the parentheses of an empty tuple", () => {
    expect(check("def f():\n    return ()\n")).toEqual([]);
    expect(check("def f():\n    yield ()\n")).toEqual([]);
    expect(check("def f():\n    return (())\n")).toEqual(["(()) -> ()"]);
  });

  it("skips one-element tuples and yield from", () => {
    expect(check("def f():\n    return (x,)\n")).toEqual([]);
    expect(check("def f():\n    yield (x,)\n")).toEqual([]);
    expect(check("def f():\n    yield from (x)\n")).toEqual([]);
    expect(check("def f(xs):\n    yield from (42, *xs)\n")).toEqual([]);
    expect(check("def f():\n    yield from ('a', 'b')\n")).toEqual([]);
    expect(check("def f():\n    yield from (('a', 'b'), ('c', 'd'))\n")).toEqual([]);
    expect(check("def f():\n    return (yield from func(in1))\n")).toEqual([]);
    expect(check("if (yield 1):\n    pass\n")).toEqual([]);
  });

  it("keeps the parentheses yield and assignment expressions need", () => {
    expect(check("def f():\n    return (yield 1)\n")).toEqual([]);
    expect(check("def f():\n    return ((yield 1))\n")).toEqual(["((yield 1)) -> (yield 1)"]);
    expect(check("def f():\n    yield ((yield 1))\n")).toEqual(["((yield 1)) -> (yield 1)"]);
    expect(check("if ((yield 1)):\n    pass\n")).toEqual(["((yield 1)) -> (yield 1)"]);
    expect(check("def f():\n    return (x := 1)\n")).toEqual([]);
    expect(check("def f():\n    yield (x := 1)\n")).toEqual([]);
    expect(check("def f():\n    return ((x := 1))\n")).toEqual(["((x := 1)) -> (x := 1)"]);
    expect(check("x = (a := 1)\n")).toEqual([]);
  });

  it("reports an and/or group whose operands are both parenthesized", () => {
    expect(check("x = ((f()) and (g()))\n")).toEqual(["((f()) and (g())) -> (f()) and (g())"]);
    expect(check("x = (a) and (b)\n")).toEqual(["(a) -> a", "(b) -> b"]);
    expect(check("x = ((a) and (b))\n")).toEqual(["((a) and (b)) -> (a) and (b)", "(a) -> a", "(b) -> b"]);
    expect(check("x = [((f()) and (g()))]\n")).toEqual(["((f()) and (g())) -> (f()) and (g())"]);
  });

  it("leaves and/or groups alone where removing the parentheses would change precedence", () => {
    expect(check("x = foo + ((f()) and (g()))\n")).toEqual([]);
    expect(check("x = ((f()) and (g())) == c\n")).toEqual([]);
    expect(check("x = ((f()) and (g())).x\n")).toEqual([]);
    expect(check("x = ((f()) and (g()))()\n")).toEqual([]);
    expect(check("x = -(a + b)\n")).toEqual([]);
    expect(check("x = not (a and b)\n")).toEqual([]);
    expect(check("x = not (a)\n")).toEqual(["(a) -> a"]);
    const binaryInBinary = "if ((True and True) or (not True and True)) and \\\n        (True or True):\n    pass\n";
    expect(check(binaryInBinary)).toEqual([]);
  });

  it("keeps an or group inside and, but not the other way round", () => {
    expect(check("x = ((f()) or (g())) and h()\n")).toEqual([]);
    expect(check("x = h() and ((f()) or (g()))\n")).toEqual([]);
    expect(check("x = ((f()) and (g())) or h()\n")).toEqual(["((f()) and (g())) -> (f()) and (g())"]);
    expect(check("x = ((f()) or (g())) or h()\n")).toEqual(["((f()) or (g())) -> (f()) or (g())"]);
    expect(check("x = h() and ((f()) and (g()))\n")).toEqual(["((f()) and (g())) -> (f()) and (g())"]);
  });

  it("keeps an and/or group after not when another and/or follows it", () => {
    expect(check("x = not ((f()) or (g())) or h()\n")).toEqual([]);
    expect(check("x = not ((f()) and (g())) and h()\n")).toEqual([]);
    expect(check("x = not ((f()) or (g())) or h() or i()\n")).toEqual([]);
    expect(check("x = not h() or ((f()) or (g()))\n")).toEqual(["((f()) or (g())) -> (f()) or (g())"]);
  });

  it("keeps an and/or group unpacked in a list or dictionary", () => {
    expect(check("x = [*((f()) or (g()))]\n")).toEqual([]);
    expect(check("x = {**((f()) or (g()))}\n")).toEqual([]);
    expect(check("h(*((f()) or (g())))\n")).toEqual(["((f()) or (g())) -> (f()) or (g())"]);
  });

  it("keeps parentheses that change an annotation or the text of an f-string", () => {
    expect(check("(x): int\n")).toEqual([]);
    expect(check("(x): int = 1\n")).toEqual([]);
    expect(check('s = f"{(x)=}"\n')).toEqual([]);
    expect(check('s = f"{(x) + y=}"\n')).toEqual([]);
    expect(check('def f():\n    s = f"{(yield (a, b))=}"\n')).toEqual([]);
    expect(check('s = f"{(x)}"\n')).toEqual(["(x) -> x"]);
  });

  it("reports parentheses in except clauses, including nested ones", () => {
    expect(check("try:\n    pass\nexcept ((A)):\n    pass\n")).toEqual(["(A) -> A"]);
    expect(redundantParenthesesFindings(stateOf("try:\n    pass\nexcept ((A)):\n    pass\n"))).toEqual([
      { from: 22, to: 25, replacement: "A" },
    ]);
    expect(check("try:\n    pass\nexcept (A) :\n    pass\n")).toEqual(["(A) -> A"]);
    expect(check("try:\n    pass\nexcept (A, B):\n    pass\n")).toEqual([]);
  });

  it("reports empty base class lists unless the option ignores them", () => {
    expect(check("class A(): pass\n")).toEqual(["() -> "]);
    expect(check("class A: pass\n")).toEqual([]);
    expect(check("class A(B): pass\n")).toEqual([]);
    expect(check("class A(B, C): pass\n")).toEqual([]);
    expect(check("class A(**kw): pass\n")).toEqual([]);
    expect(check("class A(): pass\n", { ignoreEmptyBaseClasses: true })).toEqual([]);
    expect(check("class A():\n    class B():\n        pass\n")).toEqual(["() -> ", "() -> "]);
    expect(check("class A( # c\n):\n    pass\n")).toEqual([]);
    expect(check("class A(\n):\n    pass\n")).toEqual([]);
  });

  it("skips comments, multiline parentheses, generator expressions and lambdas", () => {
    expect(check("x = (x  # c\n)\n")).toEqual([]);
    expect(check("x = (\n    a\n)\n")).toEqual([]);
    expect(check('result = (\n    "a\\n"\n    "b"\n)\n')).toEqual([]);
    expect(check("x = (x for x in y)\n")).toEqual([]);
    expect(check("f((x for x in y))\n")).toEqual([]);
    expect(check("if (x for x in y):\n    pass\n")).toEqual([]);
    expect(check("if (lambda: 1):\n    pass\n")).toEqual([]);
    expect(check("x = (a if b else c)\n")).toEqual([]);
  });

  it("skips documents with syntax errors around the parentheses", () => {
    expect(check("if (\n")).toEqual([]);
    expect(
      check("if (!m_isReverse) {\n    m_startPoint = startPoint\n} else {\n    m_endPoint = startPoint\n}\n"),
    ).toEqual([]);
  });

  it("checks error nodes at the boundaries of a node", () => {
    // The trailing `}` error belongs to the statement after the class, not to its header.
    expect(check("class A(): pass\n}")).toEqual(["() -> "]);
    // The trailing `}` error is a direct child of the malformed `if` statement, so its header is unreliable.
    expect(check("if (x): pass\n}")).toEqual([]);
    // A zero-length error at the end of an unclosed parenthesis still suppresses its findings.
    expect(check("if (x")).toEqual([]);
    expect(check("if (\n")).toEqual([]);
  });

  it("adds a space where removing parentheses would merge tokens", () => {
    expect(redundantParenthesesFindings(stateOf("if(x): pass\n"))).toEqual([{ from: 2, to: 5, replacement: " x" }]);
    expect(redundantParenthesesFindings(stateOf("return(x)\n"))).toEqual([{ from: 6, to: 9, replacement: " x" }]);
    expect(redundantParenthesesFindings(stateOf("def f():\n    return(x, x)\n"))).toEqual([
      { from: 19, to: 25, replacement: " x, x" },
    ]);
    expect(redundantParenthesesFindings(stateOf("x = (a)and(b)\n"))).toEqual([
      { from: 4, to: 7, replacement: "a " },
      { from: 10, to: 13, replacement: " b" },
    ]);
    expect(redundantParenthesesFindings(stateOf("if(größe): pass\n"))).toEqual([
      { from: 2, to: 9, replacement: " größe" },
    ]);
    expect(redundantParenthesesFindings(stateOf("if(年龄 > 18): pass\n"))).toEqual([
      { from: 2, to: 11, replacement: " 年龄 > 18" },
    ]);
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
        EditorState.create({ doc, extensions: [python, pythonRedundantParenthesesExtension(ctx), ...extra] }),
      ),
    });
    views.push(view);
    return view;
  };

  const close = (view: EditorView) => {
    views.splice(views.indexOf(view), 1);
    view.destroy();
  };

  const setInspections = (overrides: Record<string, unknown>) => {
    const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
  };

  beforeEach(() => {
    hoisted.tauri = true;
    facts = { classes: [], suppressions: [], shadowings: [] };
    docPythonFacts.mockReset().mockImplementation(async () => ({ status: "ok" as const, data: facts }));
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    setFileDiagnostics(PATH, PYTHON_REDUNDANT_PARENTHESES_PRODUCER, []);
    useProject.setState({ project: null, settings: null });
  });

  it("reports a redundant pair and removes it from the quick fix and intention", async () => {
    const view = mount("if(x): pass\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 2 }, end: { line: 0, col: 5 } },
        severity: "info",
        message: "Remove redundant parentheses",
        source: "Python",
        code: ID,
      },
    ]);
    view.dispatch({ selection: { anchor: 3 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Remove redundant parentheses"]);
    const fixes = contributedQuickFixes(view, 2, 5);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "python.removeRedundantParentheses:2",
      label: "Remove redundant parentheses",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("if x: pass\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("removes a parenthesized return tuple with spacing, and an empty base class list", async () => {
    const tuple = mount("def f():\n    return(x, x)\n");
    await reported();
    await contributedQuickFixes(tuple, 19, 25)[0]!.run();
    expect(tuple.state.doc.toString()).toBe("def f():\n    return x, x\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    close(tuple);

    const cls = mount("class A(): pass\n");
    await reported();
    await contributedQuickFixes(cls, 7, 9)[0]!.run();
    expect(cls.state.doc.toString()).toBe("class A: pass\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("if (x): pass\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(DOC);
    expect(contributedQuickFixes(view, 3, 6)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 3, 6)).toEqual([]);
  });

  it("rechecks when an option changes", async () => {
    const view = mount("class A(): pass\n");
    await reported(1);
    setInspections({ [ID]: { options: { myIgnoreEmptyBaseClasses: true } } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    setInspections({ [ID]: { options: { myIgnoreEmptyBaseClasses: false } } });
    await reported(1);
    expect(contributedQuickFixes(view, 7, 9)).toHaveLength(1);
  });

  it("drops pairs covered by a # noinspection comment", async () => {
    facts = {
      classes: [],
      shadowings: [],
      suppressions: [
        { ids: ["PyRedundantParentheses"], range: { start: { line: 0, col: 0 }, end: { line: 2, col: 0 } } },
      ],
    };
    mount("# noinspection PyRedundantParentheses\nif (x): pass\nif (y): pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 2, col: 3 }, end: { line: 2, col: 6 } }, code: ID },
    ]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("if (x): pass\n");
    await reported();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x = (1)\n" } });
    expect(diagnosticsFor(PATH)[0]?.range).toEqual({ start: { line: 0, col: 3 }, end: { line: 0, col: 6 } });
    await vi.waitFor(
      () => expect(diagnosticsFor(PATH)[0]?.range).toEqual({ start: { line: 0, col: 4 }, end: { line: 0, col: 7 } }),
      { timeout: 3000 },
    );
    expect(docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("drops a stale facts reply when the document changes while it is pending", async () => {
    let resolveFirst!: (value: { status: "ok"; data: PythonFacts }) => void;
    docPythonFacts.mockImplementationOnce(
      () => new Promise<{ status: "ok"; data: PythonFacts }>((resolve) => (resolveFirst = resolve)),
    );
    const view = mount("if (x): pass\n");
    await vi.waitFor(() => expect(docPythonFacts).toHaveBeenCalledTimes(1), { timeout: 3000 });
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "if (y): pass\n" } });
    resolveFirst({ status: "ok", data: facts });
    await wait(20);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await reported();
    expect(docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("if (x): pass\n");
    await reported();
    const [stale] = contributedQuickFixes(view, 2, 5);
    expect(stale).toMatchObject({ label: "Remove redundant parentheses", quickFix: true });
    view.dispatch({ changes: { from: 4, to: 5, insert: "y" } });
    expect(contributedQuickFixes(view, 2, 5)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("if (y): pass\n");
    await vi.waitFor(
      () => expect(contributedQuickFixes(view, 2, 5).map((f) => f.label)).toEqual(["Remove redundant parentheses"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 2, 5);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("if y: pass\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("if (x): pass\n");
    await reported();
    view.dispatch({ changes: { from: 0, to: 0, insert: "\n" } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(500);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("if (x): pass\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 2, 5)).toEqual([]);
  });

  it("is inactive outside Tauri", async () => {
    hoisted.tauri = false;
    mount("if (x): pass\n");
    await wait(50);
    expect(docPythonFacts).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);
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
    expect(pythonRedundantParenthesesExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "typescript" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(pythonRedundantParenthesesExtension(ctx(patch))).toEqual([]);
  });
});
