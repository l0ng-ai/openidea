import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { TreeCursor } from "@lezer/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import { PYTHON_DIVISION_BY_ZERO_INSPECTION as ID, PYTHON_DIVISION_BY_ZERO_PRODUCER } from "@/platform/inspections";
import { commands, type PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { divisionByZeroFindings, pythonDivisionByZeroExtension } from "./pythonDivisionByZero";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));
const check = (source: string) => divisionByZeroFindings(stateOf(source)).map(({ from, to }) => source.slice(from, to));

describe("divisionByZeroFindings", () => {
  it("knows that a loop comes back with a later value", () => {
    expect(check("n = 0\nfor x in xs:\n    if n:\n        print(10 / n)\n    n += 1\n")).toEqual([]);
    expect(check("n = 0\nwhile c:\n    print(10 / n)\n    n = 3\n")).toEqual([]);
    expect(check("n = 0\nwhile c:\n    for x in xs:\n        print(10 / n)\n    n = 3\n")).toEqual([]);
    expect(check("n = 0\nfor x in xs:\n    print(10 / n)\nn = 3\n")).toEqual(["10 / n"]);
  });

  it.each([
    ["division", "1 / 0", ["1 / 0"]],
    ["floor division", "1 // 0", ["1 // 0"]],
    ["remainder", "1 % 0", ["1 % 0"]],
    ["division by a float", "1 / 0.0", ["1 / 0.0"]],
    ["division by an exponent", "1 / 0e0", ["1 / 0e0"]],
    ["division by an imaginary zero", "1 / 0j", ["1 / 0j"]],
    ["division by a hex zero", "1 / 0x0", ["1 / 0x0"]],
    ["division by an octal zero", "1 / 0o0", ["1 / 0o0"]],
    ["division by a binary zero", "1 / 0b0", ["1 / 0b0"]],
    ["division by an underscore zero", "1 / 0_0", ["1 / 0_0"]],
    ["division by an underscored float zero", "1 / 0.0_0", ["1 / 0.0_0"]],
    ["division by a bare fraction zero", "1 / .0", ["1 / .0"]],
    ["division by False", "1 / False", ["1 / False"]],
    ["division by a unary plus zero", "1 / +0", ["1 / +0"]],
    ["division by a unary minus zero", "1 / -0", ["1 / -0"]],
    ["division by a unary minus float zero", "1 / -0.0", ["1 / -0.0"]],
    ["division by a parenthesized zero", "1 / (0)", ["1 / (0)"]],
    ["division by nested parenthesized zeros", "1 / ((0))", ["1 / ((0))"]],
    ["a negative integer dividend", "-1 / 0", ["-1 / 0"]],
    ["a unary float dividend", "+1.5 / 0", ["+1.5 / 0"]],
    ["a parenthesized dividend", "(2) / 0", ["(2) / 0"]],
    ["a complex dividend", "1j / 0", ["1j / 0"]],
    ["a zero dividend", "0 / 0", ["0 / 0"]],
    ["a negative zero dividend", "-0 / 0", ["-0 / 0"]],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual(expected);
  });

  it("does not treat True as zero", () => {
    expect(check("1 / True")).toEqual([]);
    expect(check("1 / -True")).toEqual([]);
    expect(check("1 // True")).toEqual([]);
    expect(check("1 % True")).toEqual([]);
  });

  it("reports complex dividends only for true division", () => {
    expect(check("1j / 0")).toEqual(["1j / 0"]);
    expect(check("1j // 0")).toEqual([]);
    expect(check("1j % 0")).toEqual([]);
    expect(check("(1j) % 0")).toEqual([]);
  });

  it("follows same-scope names assigned literals", () => {
    expect(check("x = 0\n1 / x\n")).toEqual(["1 / x"]);
    expect(check("x = 0.0\n1 // x\n")).toEqual(["1 // x"]);
    expect(check("x = 0e0\n1 % x\n")).toEqual(["1 % x"]);
    expect(check("x = 0j\n1 / x\n")).toEqual(["1 / x"]);
    expect(check("x = 0x0\n1 / x\n")).toEqual(["1 / x"]);
    expect(check("x = False\n1 % x\n")).toEqual(["1 % x"]);
    expect(check("x = -0\n1 / x\n")).toEqual(["1 / x"]);
    expect(check("x = (0)\n1 / x\n")).toEqual(["1 / x"]);
    expect(check("x = 1\ny = x / 0\n")).toEqual(["x / 0"]);
    expect(check("x = 1.5\ny = x // 0\n")).toEqual(["x // 0"]);
    expect(check("x = 1j\ny = x / 0\n")).toEqual(["x / 0"]);
    expect(check("x = 1j\ny = x // 0\n")).toEqual([]);
    expect(check("x = 1j\ny = x % 0\n")).toEqual([]);
    expect(check("x = 0\ny = x / 0\n")).toEqual(["x / 0"]);
    expect(check("x = 0  # a comment\n1 / x\n")).toEqual(["1 / x"]);
    expect(check("a = b = 0\n1 / a\n")).toEqual(["1 / a"]);
    expect(check("a = b = 0\n1 / b\n")).toEqual(["1 / b"]);
  });

  it("uses the latest assignment before the use", () => {
    expect(check("x = 0\nx = 1\n1 / x\n")).toEqual([]);
    expect(check("x = 1\nx = 0\n1 / x\n")).toEqual(["1 / x"]);
    expect(check("x = 0\nx = get()\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nx = None\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nx = 1 + 0\n1 / x\n")).toEqual([]);
    expect(check("1 / x\nx = 0\n")).toEqual([]);
    expect(check("x = 0\nx += 1\n1 / x\n")).toEqual([]);
  });

  it("does not constant-fold expressions or follow aliases", () => {
    expect(check("1 / (1 - 1)")).toEqual([]);
    expect(check("1 / (1 + 0)")).toEqual([]);
    expect(check("x = 1 - 1\n1 / x\n")).toEqual([]);
    expect(check("x = 0\ny = x\n1 / y\n")).toEqual([]);
    expect(check("x = int()\n1 / x\n")).toEqual([]);
    expect(check("x = 0 if c else 0\n1 / x\n")).toEqual([]);
  });

  it("reports augmented assignments", () => {
    expect(check("x = 1\nx /= 0\n")).toEqual(["x /= 0"]);
    expect(check("x = 1\nx //= 0\n")).toEqual(["x //= 0"]);
    expect(check("x = 1\nx %= 0\n")).toEqual(["x %= 0"]);
    expect(check("x: int = 1\nx %= 0\n")).toEqual(["x %= 0"]);
    expect(check("x: float\nx /= 0\n")).toEqual(["x /= 0"]);
    expect(check("x = 1\nx /= False\n")).toEqual(["x /= False"]);
    expect(check("x = 1\nx /= (0)\n")).toEqual(["x /= (0)"]);
    expect(check("x = 1\nx /= 1\n")).toEqual([]);
    expect(check("x = 1j\nx /= 0\n")).toEqual(["x /= 0"]);
    expect(check("x = 1j\nx //= 0\n")).toEqual([]);
    expect(check("x = 1j\nx %= 0\n")).toEqual([]);
    expect(check("x /= 0\n")).toEqual([]);
  });

  it("checks annotated variables and parameters", () => {
    expect(check("x: int\ny = x / 0\n")).toEqual(["x / 0"]);
    expect(check("x: float = get()\ny = x // 0\n")).toEqual(["x // 0"]);
    expect(check("x: complex = get()\ny = x / 0\n")).toEqual(["x / 0"]);
    expect(check("x: complex = get()\ny = x % 0\n")).toEqual([]);
    expect(check("x: complex = get()\ny = x // 0\n")).toEqual([]);
    expect(check("x: int = 0\ny = 1 / x\n")).toEqual(["1 / x"]);
    expect(check("x: builtins.int\ny = x / 0\n")).toEqual(["x / 0"]);
    expect(check('x: "int"\ny = x / 0\n')).toEqual(["x / 0"]);
    expect(check("x: Optional[int]\ny = x / 0\n")).toEqual([]);
    expect(check("def f(x: int):\n    return x / 0\n")).toEqual(["x / 0"]);
    expect(check("def f(x: float):\n    return x // 0\n")).toEqual(["x // 0"]);
    expect(check("def f(x: complex):\n    return x / 0\n")).toEqual(["x / 0"]);
    expect(check("def f(x: complex):\n    return x % 0\n")).toEqual([]);
    expect(check('def f(x: "int"):\n    return x / 0\n')).toEqual(["x / 0"]);
    expect(check("def f(x):\n    return x / 0\n")).toEqual([]);
    expect(check("def f(x: str):\n    return x / 0\n")).toEqual([]);
    expect(check("def f(x: str):\n    return x % 0\n")).toEqual([]);
    expect(check("def f(x: bytes):\n    return x % 0\n")).toEqual([]);
    expect(check("def f(x: bytearray):\n    return x % 0\n")).toEqual([]);
    expect(check("f = lambda x: x / 0\n")).toEqual([]);
  });

  it("skips unknown names, attributes, subscripts and call results", () => {
    expect(check("x / 0\n")).toEqual([]);
    expect(check("1 / x\n")).toEqual([]);
    expect(check("obj.x / 0\n")).toEqual([]);
    expect(check("a[0] / 0\n")).toEqual([]);
    expect(check("f() / 0\n")).toEqual([]);
    expect(check("1 / f()\n")).toEqual([]);
    expect(check("1 / obj.x\n")).toEqual([]);
    expect(check("x = get()\nx / 0\n")).toEqual([]);
    expect(check("x = get()\n1 / x\n")).toEqual([]);
    expect(check("def f():\n    return 1 / x\n")).toEqual([]);
    expect(check("x = 0\n1 / obj.x\n")).toEqual([]);
    expect(check("obj.x = 0\n1 / obj.x\n")).toEqual([]);
    expect(check("a[0] = 0\n1 / a[0]\n")).toEqual([]);
    expect(check("x = 0\n1 / (x if c else 0)\n")).toEqual([]);
    expect(check("x = 0\n1 / f(x)\n")).toEqual([]);
  });

  it("keeps outer-scope names out of the check", () => {
    expect(check("x = 0\ndef f():\n    return 1 / x\n")).toEqual([]);
    expect(check("x = 0\nclass C:\n    y = 1 / x\n")).toEqual([]);
    expect(check("x = 0\nf = lambda: 1 / x\n")).toEqual([]);
    expect(check("x = 0\ny = [1 / x for _ in range(1)]\n")).toEqual([]);
    expect(check("def f():\n    x = 0\n    return 1 / x\n")).toEqual(["1 / x"]);
    expect(check("class C:\n    x = 0\n    y = 1 / x\n")).toEqual(["1 / x"]);
  });

  it("skips conditional and multiple-path assignments", () => {
    expect(check("x = 0\nif c:\n    x = 1\n1 / x\n")).toEqual([]);
    expect(check("if c:\n    x = 0\n1 / x\n")).toEqual([]);
    expect(check("if c:\n    x = 0\n    y = 1 / x\n")).toEqual([]);
    expect(check("x = 0\nif c:\n    pass\nelse:\n    x = 1\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nfor _ in range(1):\n    x = 1\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nwhile c:\n    x = 1\n1 / x\n")).toEqual([]);
    expect(check("x = 0\ntry:\n    x = 1\nexcept Exception:\n    pass\n1 / x\n")).toEqual([]);
    expect(check("x = 0\ndef f(c):\n    if c:\n        x = 1\n    return 1 / x\n")).toEqual([]);
    expect(check("if c:\n    a = b = 0\n1 / a\n")).toEqual([]);
  });

  it("skips names rebound through scope, import, definition, delete or walrus bindings", () => {
    expect(check("def f():\n    global x\n    x = 0\n    return 1 / x\n")).toEqual([]);
    expect(
      check(
        "def outer():\n    x = 0\n    def inner():\n        nonlocal x\n        x = 0\n" +
          "        return 1 / x\n    return inner\n",
      ),
    ).toEqual([]);
    expect(check("x = 0\nimport x\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nfrom m import x\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nfrom m import y as x\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nfrom m import x as y\n1 / x\n")).toEqual(["1 / x"]);
    expect(check("a = 0\nimport a.b\n1 / a\n")).toEqual([]);
    expect(check("b = 0\nimport a.b\n1 / b\n")).toEqual(["1 / b"]);
    expect(check("x = 0\ndef x():\n    pass\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nclass x:\n    pass\n1 / x\n")).toEqual([]);
    expect(check("x = 0\ndel x\n1 / x\n")).toEqual([]);
    expect(check("x = 0\n(x := 1)\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nfor x in xs:\n    pass\n1 / x\n")).toEqual([]);
    expect(check("x = 0\ntype x = int\n1 / x\n")).toEqual([]);
    expect(check("x = 0\ndef f():\n    global x\n    x = 1\n1 / x\n")).toEqual([]);
    expect(
      check("def outer():\n    x = 0\n    def inner():\n        nonlocal x\n        x = 1\n    return 1 / x\n"),
    ).toEqual([]);
  });

  it("skips formatting with % on strings, bytes and bytearrays", () => {
    expect(check("'%d' % 0")).toEqual([]);
    expect(check("('%d') % 0")).toEqual([]);
    expect(check('"""%d""" % 0')).toEqual([]);
    expect(check("b'%d' % 0")).toEqual([]);
    expect(check("f'%d' % 0")).toEqual([]);
    expect(check("bytearray(b'%d') % 0")).toEqual([]);
    expect(check("str(0) % 0")).toEqual([]);
    expect(check("s = '%d'\ny = s % 0\n")).toEqual([]);
    expect(check("s = b'%d'\ny = s % 0\n")).toEqual([]);
    expect(check("s = f'%d'\ny = s % 0\n")).toEqual([]);
    expect(check("s = bytearray(b'%d')\ny = s % 0\n")).toEqual([]);
    expect(check("s: str = get()\ny = s % 0\n")).toEqual([]);
    expect(check("s: bytes = get()\ny = s % 0\n")).toEqual([]);
    expect(check("s: str = get()\ns %= 0\n")).toEqual([]);
    expect(check("s: str\ns %= 0\n")).toEqual([]);
    expect(check("s = '%d'\ns %= 0\n")).toEqual([]);
    expect(check("'%d' / 0\n")).toEqual([]);
  });

  it("does not treat non-simple assignment targets or values as known", () => {
    expect(check("x, y = 0, 0\n1 / x\n")).toEqual([]);
    expect(check("x, y = 0, 0\nx / 0\n")).toEqual([]);
    expect(check("x = (0,)\n1 / x\n")).toEqual([]);
    expect(check("x = [0]\n1 / x\n")).toEqual([]);
    expect(check("x = str(0)\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nx = (0,)\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nx = str(0)\n1 / x\n")).toEqual([]);
    expect(check("x = 0\nx = False\n1 / x\n")).toEqual(["1 / x"]);
  });

  it("reports literals in functions, classes, lambdas, defaults and comprehensions", () => {
    expect(check("def f():\n    return 1 / 0\n")).toEqual(["1 / 0"]);
    expect(check("class C:\n    y = 1 / 0\n")).toEqual(["1 / 0"]);
    expect(check("class C(1 / 0):\n    pass\n")).toEqual(["1 / 0"]);
    expect(check("f = lambda: 1 / 0\n")).toEqual(["1 / 0"]);
    expect(check("values = [1 / 0 for _ in range(3)]\n")).toEqual(["1 / 0"]);
    expect(check("def f(x=1 / 0):\n    pass\n")).toEqual(["1 / 0"]);
    expect(check("async def f():\n    x = 1\n    return x / 0\n")).toEqual(["x / 0"]);
  });

  it("uses for and with targets only after their header expressions", () => {
    expect(check("x = 0\nfor x in xs:\n    y = 1 / x\n")).toEqual([]);
    expect(check("x = 0\nfor a, x in pairs:\n    y = 1 / x\n")).toEqual([]);
    expect(check("x = 0\nfor y in [1 / x]:\n    pass\n")).toEqual(["1 / x"]);
    expect(check("x = 0\nfor x in [1 / x]:\n    pass\n")).toEqual(["1 / x"]);
    expect(check("x = 0\nwith ctx() as x:\n    y = 1 / x\n")).toEqual([]);
    expect(check("x = 0\nwith 1 / x as y:\n    pass\n")).toEqual(["1 / x"]);
    expect(check("x = 0\ntry:\n    pass\nexcept Exception as x:\n    y = 1 / x\n")).toEqual([]);
  });

  it("does not report non-numeric dividends", () => {
    expect(check("True / 0\n")).toEqual([]);
    expect(check("False / 0\n")).toEqual([]);
    expect(check("None / 0\n")).toEqual([]);
    expect(check("x = True\ny = x / 0\n")).toEqual([]);
    expect(check("x = False\ny = x / 0\n")).toEqual([]);
    expect(check("s = 'a'\ny = s / 0\n")).toEqual([]);
  });

  it("reports expression and augmented assignment ranges", () => {
    expect(check("value = (1 / 0)\n")).toEqual(["1 / 0"]);
    expect(check("x = 1\nx /= 0\n")).toEqual(["x /= 0"]);
    expect(check("x = 1; x //= 0\n")).toEqual(["x //= 0"]);
    expect(check("a = 1\nb = 2\na /= 0\nb //= 0\n")).toEqual(["a /= 0", "b //= 0"]);
  });

  it("reports multiple findings in source order", () => {
    expect(check("x = 5\ny = 1 / 0\nz = x % 0\nx //= 0\n")).toEqual(["1 / 0", "x % 0", "x //= 0"]);
  });

  it("ignores other operators and non-zero divisors", () => {
    expect(check("1 / 1")).toEqual([]);
    expect(check("1 // 1")).toEqual([]);
    expect(check("1 % 1")).toEqual([]);
    expect(check("1 ** 0")).toEqual([]);
    expect(check("1 + 0")).toEqual([]);
    expect(check("1 / -1")).toEqual([]);
    expect(check("1 / None")).toEqual([]);
    expect(check("None / 0")).toEqual([]);
    expect(check("1 + 0\na and b\n1 ** 0\nx = 1\nx += 2\n")).toEqual([]);
  });

  it("ignores other operators without walking their subtrees", () => {
    const state = stateOf("a = 1\nb = a + 2 * 3\nc = a and b or a\nx = 1\nx += 2\n");
    const iterate = vi.spyOn(TreeCursor.prototype, "iterate");
    try {
      expect(divisionByZeroFindings(state)).toEqual([]);
      expect(iterate).not.toHaveBeenCalled();
    } finally {
      iterate.mockRestore();
    }
  });

  it("skips incomplete expressions", () => {
    expect(check("1 /\n")).toEqual([]);
    expect(check("x /= \n")).toEqual([]);
    expect(check("1 / (\n")).toEqual([]);
    expect(check("1 + (0\n")).toEqual([]);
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
      extensions: [python, lspDoc.of(context), pythonDivisionByZeroExtension(context)],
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
  setFileDiagnostics(PATH, PYTHON_DIVISION_BY_ZERO_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the division by zero inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("x = 1 / 0\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 4 }, end: { line: 0, col: 9 } },
        severity: "warning",
        message: "Division by zero",
        source: "Python",
        code: ID,
      },
    ]);
  });

  it("reports augmented assignments over the whole statement", async () => {
    mount("x = 1\nx /= 0\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 6 } },
        severity: "warning",
        message: "Division by zero",
        code: ID,
      },
    ]);
  });

  it("offers no quick fix", async () => {
    const view = mount("1 / 0\n");
    await reported();
    expect(contributedQuickFixes(view, 0, 5)).toEqual([]);
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    profile({ [ID]: { enabled: false } });
    mount("1 / 0\n");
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

  it("drops findings covered by a PyDivisionByZero noinspection comment", async () => {
    docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        shadowings: [],
        suppressions: [
          {
            ids: ["PyDivisionByZero"],
            range: { start: { line: 0, col: 0 }, end: { line: 0, col: 8 } },
          },
        ],
      }),
    );
    mount("1 / 0\n2 / 0\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 1, col: 0 }, end: { line: 1, col: 5 } }, code: ID },
    ]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("1 / 0\n");
    await reported();
    view.dispatch({ changes: { from: 4, to: 5, insert: "1" } });
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
    view.dispatch({ changes: { from: 4, to: 5, insert: "0" } });
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Division by zero", code: ID }]);
  });

  it("drops a stale facts reply when the document changes while it is pending", async () => {
    let resolveFirst!: (value: { status: "ok"; data: PythonFacts }) => void;
    docPythonFacts.mockImplementationOnce(
      () => new Promise<{ status: "ok"; data: PythonFacts }>((resolve) => (resolveFirst = resolve)),
    );
    const view = mount("1 / 0\n");
    await vi.waitFor(() => expect(docPythonFacts).toHaveBeenCalledTimes(1), { timeout: 3000 });
    view.dispatch({ changes: { from: 4, to: 5, insert: "00" } });
    resolveFirst(ok());
    await wait(20);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await reported();
    expect(docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("1 / 0\n");
    await reported();
    view.dispatch({ changes: { from: 0, to: 0, insert: "\n" } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(500);
    expect(docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("only applies to editable, non-virtual Python documents", () => {
    expect(pythonDivisionByZeroExtension({ ...ctx, language: "typescript" })).toEqual([]);
    expect(pythonDivisionByZeroExtension({ ...ctx, virtual: true })).toEqual([]);
    expect(pythonDivisionByZeroExtension({ ...ctx, readOnly: true })).toEqual([]);
    expect(pythonDivisionByZeroExtension({ ...ctx, doc: -1 })).toEqual([]);
    expect(pythonDivisionByZeroExtension(ctx)).not.toEqual([]);
  });
});
