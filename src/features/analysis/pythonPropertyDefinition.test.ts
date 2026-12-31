import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import {
  PYTHON_PROPERTY_DEFINITION_INSPECTION as ID,
  PYTHON_PROPERTY_DEFINITION_PRODUCER,
} from "@/platform/inspections";
import { commands, type PythonFacts } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import {
  propertyDefinitionFindings,
  pythonPropertyDefinitionExtension,
  type PropertyDefinitionFinding,
} from "./pythonPropertyDefinition";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

function findingsOf(source: string): PropertyDefinitionFinding[] {
  return propertyDefinitionFindings(stateOf(source));
}

/** Each finding as "kind:covered source text" in source order. */
function check(source: string): string[] {
  return findingsOf(source).map(({ kind, from, to }) => `${kind}:${source.slice(from, to)}`);
}

function applySignatureFix(source: string): string {
  const finding = findingsOf(source).find((f) => f.signatureFix);
  if (!finding?.signatureFix) throw new Error("expected a signature fix");
  const { from, to, insert } = finding.signatureFix;
  return source.slice(0, from) + insert + source.slice(to);
}

function hasSignatureFix(source: string): boolean {
  return findingsOf(source).some((f) => f.signatureFix !== null);
}

describe("propertyDefinitionFindings", () => {
  it("reports a setter or deleter decorator whose name differs from the function name", () => {
    expect(check("class C:\n    @x.setter\n    def y(self, value):\n        pass\n")).toEqual([
      "nameMismatch:@x.setter",
    ]);
    expect(check("class C:\n    @x.deleter\n    def y(self):\n        pass\n")).toEqual(["nameMismatch:@x.deleter"]);
    expect(check("class C:\n    @x.setter\n    def x(self, value):\n        pass\n")).toEqual([]);
    expect(check("class C:\n    @x.deleter\n    def x(self):\n        pass\n")).toEqual([]);
  });

  it("reports getter, setter and deleter signature advice on the function name", () => {
    expect(check("class C:\n    @property\n    def x(self, other):\n        return 1\n")).toEqual([
      "getterSignature:x",
    ]);
    expect(check("class C:\n    @property\n    def x():\n        return 1\n")).toEqual(["getterSignature:x"]);
    expect(check("class C:\n    @x.setter\n    def x(self):\n        pass\n")).toEqual(["setterSignature:x"]);
    expect(check("class C:\n    @x.deleter\n    def x(self, other):\n        pass\n")).toEqual(["deleterSignature:x"]);
    expect(check("class C:\n    @x.deleter\n    def x():\n        pass\n")).toEqual(["deleterSignature:x"]);
  });

  it("accepts correct signatures, counting defaults and annotations", () => {
    expect(check("class C:\n    @property\n    def x(self):\n        return 1\n")).toEqual([]);
    expect(check("class C:\n    @x.setter\n    def x(self, value):\n        pass\n")).toEqual([]);
    expect(check("class C:\n    @x.deleter\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check('class C:\n    @x.setter\n    def x(self: "C", value: int = 0):\n        pass\n')).toEqual([]);
    expect(check('class C:\n    @property\n    def x(self: "C" = 0):\n        return 1\n')).toEqual([]);
  });

  it("accepts any name for the instance parameter", () => {
    expect(check("class M(type):\n    @property\n    def x(cls):\n        return 1\n")).toEqual([]);
    expect(check("class C:\n    @x.setter\n    def x(this, value):\n        pass\n")).toEqual([]);
  });

  it("skips signature checks for * and / markers and parameter syntax errors", () => {
    expect(check("class C:\n    @property\n    def x(self, *args):\n        return 1\n")).toEqual([]);
    expect(check("class C:\n    @property\n    def x(self, **kwargs):\n        return 1\n")).toEqual([]);
    expect(check("class C:\n    @property\n    def x(self, *, a):\n        return 1\n")).toEqual([]);
    expect(check("class C:\n    @property\n    def x(self, /, other):\n        return 1\n")).toEqual([]);
    expect(check("class C:\n    @property\n    def x(self, other, /):\n        return 1\n")).toEqual([]);
    expect(check("class C:\n    @property\n    def x(self, a=):\n        return 1\n")).toEqual([]);
  });

  it("requires a getter to return a value, yield or raise", () => {
    const getter = (body: string) => `class C:\n    @property\n    def x(self):\n${body}`;
    expect(check(getter("        return 1\n"))).toEqual([]);
    expect(check(getter("        return None\n"))).toEqual([]);
    expect(check(getter("        yield 1\n"))).toEqual([]);
    expect(check(getter("        yield\n"))).toEqual([]);
    expect(check(getter("        yield from items\n"))).toEqual([]);
    expect(check(getter("        raise ValueError\n"))).toEqual([]);
    expect(check(getter("        if ready:\n            return 1\n"))).toEqual([]);
    expect(check(getter("        pass\n"))).toEqual(["getterReturn:x"]);
    expect(check(getter("        return\n"))).toEqual(["getterReturn:x"]);
    expect(check(getter("        def inner():\n            return 1\n"))).toEqual(["getterReturn:x"]);
  });

  it("reports a setter that returns a value or yields", () => {
    const setter = (body: string) => `class C:\n    @x.setter\n    def x(self, value):\n${body}`;
    expect(check(setter("        return 1\n"))).toEqual(["setterReturn:x"]);
    expect(check(setter("        return None\n"))).toEqual(["setterReturn:x"]);
    expect(check(setter("        yield 1\n"))).toEqual(["setterReturn:x"]);
    expect(check(setter("        result = yield 1\n"))).toEqual(["setterReturn:x"]);
    expect(check(setter("        return\n"))).toEqual([]);
    expect(check(setter("        raise ValueError\n"))).toEqual([]);
    expect(check(setter("        pass\n"))).toEqual([]);
    expect(check(setter("        def inner():\n            return 1\n"))).toEqual([]);
  });

  it("reports a deleter that returns a value or yields", () => {
    const deleter = (body: string) => `class C:\n    @x.deleter\n    def x(self):\n${body}`;
    expect(check(deleter("        return 1\n"))).toEqual(["deleterReturn:x"]);
    expect(check(deleter("        yield 1\n"))).toEqual(["deleterReturn:x"]);
    expect(check(deleter("        return\n"))).toEqual([]);
    expect(check(deleter("        raise RuntimeError\n"))).toEqual([]);
    expect(check(deleter("        pass\n"))).toEqual([]);
  });

  it("skips return checks for abstract methods and Protocol classes", () => {
    expect(check("class C:\n    @abstractmethod\n    @property\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C:\n    @property\n    @abc.abstractmethod\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C:\n    @abstractproperty\n    @property\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C:\n    @abc.abstractproperty\n    @property\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C:\n    @mod.abstractmethod\n    @property\n    def x(self):\n        pass\n")).toEqual([]);
    expect(
      check("class C:\n    @x.setter\n    @abc.abstractmethod\n    def x(self, value):\n        return 1\n"),
    ).toEqual([]);
    expect(check("class C(Protocol):\n    @property\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C(typing.Protocol):\n    @property\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C(Base, typing.Protocol):\n    @property\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C(Base):\n    @property\n    def x(self):\n        pass\n")).toEqual(["getterReturn:x"]);
    expect(check("class C:\n    @abstractmethod\n    @property\n    def x(self, other):\n        pass\n")).toEqual([
      "getterSignature:x",
    ]);
    expect(check("class C(Protocol):\n    @property\n    def x(self, other):\n        pass\n")).toEqual([
      "getterSignature:x",
    ]);
  });

  it("reports non-string literal doc arguments in property() calls", () => {
    const call = (args: string) => `class C:\n    x = property(${args})\n`;
    for (const value of ["123", "1.5", "-1", "[1]", "{}", "(1, 2)", "{1, 2}", "True", "False", "None"]) {
      expect(check(call(`doc=${value}`))).toEqual([`docParameter:${value}`]);
    }
    for (const value of ['"text"', 'f"{x}"', "name", "get_doc()", "1 + 2"]) {
      expect(check(call(`doc=${value}`))).toEqual([]);
    }
  });

  it("reports non-callable literal accessor arguments in property() calls", () => {
    const call = (args: string) => `class C:\n    x = property(${args})\n`;
    for (const value of ["1", '"text"', "[1]", "{}", "(1,)", "{1}", "True", "False", "-1"]) {
      expect(check(call(`fget=${value}`))).toEqual([`callableArgument:${value}`]);
    }
    expect(check(call('fset="text"'))).toEqual(['callableArgument:"text"']);
    expect(check(call("fdel=[1]"))).toEqual(["callableArgument:[1]"]);
    for (const value of ["None", "getter", "obj.setter", "lambda self: del_value(self)", "make_getter()", "1 + 2"]) {
      expect(check(call(`fget=${value}`))).toEqual([]);
    }
    expect(check(call("fget=None, fset=None, fdel=None"))).toEqual([]);
    expect(check(call("other=1, doc2=2"))).toEqual([]);
    expect(check(call("1, 2"))).toEqual([]);
    expect(check(call("doc=1, fget=2, fset=None"))).toEqual(["docParameter:1", "callableArgument:2"]);
  });

  it("ignores property() calls outside class bodies and non-property calls", () => {
    expect(check("x = property(doc=1)\n")).toEqual([]);
    expect(check("class C:\n    x = factory(doc=1)\n")).toEqual([]);
    expect(check("class C:\n    x = builtins.property(doc=1)\n")).toEqual([]);
    expect(check("class C:\n    def m(self):\n        x = property(doc=1)\n")).toEqual([]);
  });

  it("ignores functions and classes outside a class body", () => {
    expect(check("@property\ndef x(self):\n    pass\n")).toEqual([]);
    expect(check("@x.setter\ndef y(self, value):\n    pass\n")).toEqual([]);
    expect(check("class C:\n    def m(self):\n        @property\n        def x(self):\n            pass\n")).toEqual(
      [],
    );
    expect(check("@dec\nclass D:\n    pass\n")).toEqual([]);
    expect(check("if condition:\n    @property\n    def x(self):\n        pass\n")).toEqual([]);
  });

  it("treats @property as a getter for any function name and ignores other decorators", () => {
    expect(check("class C:\n    @property\n    def value(self):\n        pass\n")).toEqual(["getterReturn:value"]);
    expect(check("class C:\n    @property\n    def _value(self):\n        return 1\n")).toEqual([]);
    expect(check("class C:\n    @property\n    def _value(self, other):\n        return 1\n")).toEqual([
      "getterSignature:_value",
    ]);
    expect(check("class C:\n    @cached_property\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C:\n    @property()\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C:\n    @builtins.property\n    def x(self):\n        pass\n")).toEqual([]);
    expect(check("class C:\n    @x.property\n    def x(self):\n        pass\n")).toEqual([]);
  });
});

describe("the update parameters fix", () => {
  it("rewrites getter, setter and deleter parameter lists", () => {
    expect(applySignatureFix("class C:\n    @property\n    def x(self, other):\n        return 1\n")).toBe(
      "class C:\n    @property\n    def x(self):\n        return 1\n",
    );
    expect(applySignatureFix("class C:\n    @property\n    def x():\n        return 1\n")).toBe(
      "class C:\n    @property\n    def x(self):\n        return 1\n",
    );
    expect(applySignatureFix("class C:\n    @x.setter\n    def x(self, value, extra):\n        pass\n")).toBe(
      "class C:\n    @x.setter\n    def x(self, value):\n        pass\n",
    );
    expect(applySignatureFix("class C:\n    @x.setter\n    def x(self):\n        pass\n")).toBe(
      "class C:\n    @x.setter\n    def x(self, value):\n        pass\n",
    );
    expect(applySignatureFix("class C:\n    @x.setter\n    def x():\n        pass\n")).toBe(
      "class C:\n    @x.setter\n    def x(self, value):\n        pass\n",
    );
    expect(applySignatureFix("class C:\n    @x.deleter\n    def x(self, other):\n        pass\n")).toBe(
      "class C:\n    @x.deleter\n    def x(self):\n        pass\n",
    );
  });

  it("keeps existing parameter text, annotations, defaults and the return annotation", () => {
    expect(applySignatureFix('class C:\n    @property\n    def x(self: "C", other) -> int:\n        return 1\n')).toBe(
      'class C:\n    @property\n    def x(self: "C") -> int:\n        return 1\n',
    );
    expect(applySignatureFix("class C:\n    @property\n    def x(other: int, extra):\n        return 1\n")).toBe(
      "class C:\n    @property\n    def x(other: int):\n        return 1\n",
    );
    expect(
      applySignatureFix("class C:\n    @x.setter\n    def x(self, value: int = 1, extra) -> None:\n        pass\n"),
    ).toBe("class C:\n    @x.setter\n    def x(self, value: int = 1) -> None:\n        pass\n");
  });

  it("offers no fix for a multi-line parameter list or one with comments", () => {
    const multiline = "class C:\n    @property\n    def x(\n        self,\n        other,\n    ):\n        return 1\n";
    const comment = "class C:\n    @property\n    def x(self,  # note\n          other):\n        return 1\n";
    expect(check(multiline)).toEqual(["getterSignature:x"]);
    expect(check(comment)).toEqual(["getterSignature:x"]);
    expect(hasSignatureFix(multiline)).toBe(false);
    expect(hasSignatureFix(comment)).toBe(false);
  });

  it("is offered only for signature findings", () => {
    expect(hasSignatureFix("class C:\n    @x.setter\n    def y(self, value):\n        pass\n")).toBe(false);
    expect(hasSignatureFix("class C:\n    @property\n    def x(self):\n        pass\n")).toBe(false);
    expect(hasSignatureFix("class C:\n    x = property(doc=1)\n")).toBe(false);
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

function mount(doc: string, extra: Extension[] = []) {
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      extensions: [python, lspDoc.of(ctx), pythonPropertyDefinitionExtension(ctx), ...extra],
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
  setFileDiagnostics(PATH, PYTHON_PROPERTY_DEFINITION_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the property definition inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("class C:\n    @property\n    def x(self, other):\n        return 1\n");
    await reported();
    expect(docPythonFacts).toHaveBeenCalledWith(ctx.doc);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 2, col: 8 }, end: { line: 2, col: 9 } },
        severity: "warning",
        message: "Getter signature should be (self)",
        source: "Python",
        code: ID,
      },
    ]);
  });

  it("publishes the exact message for every finding kind", async () => {
    mount(
      "class C:\n" +
        "    @property\n" +
        "    def a(self, other):\n" +
        "        pass\n" +
        "    @a.setter\n" +
        "    def a(self):\n" +
        "        return 1\n" +
        "    @a.deleter\n" +
        "    def a(self):\n" +
        "        yield 1\n" +
        "    @a.deleter\n" +
        "    def a(self, extra):\n" +
        "        pass\n" +
        "    @b.setter\n" +
        "    def c(self, value):\n" +
        "        pass\n" +
        "    x = property(doc=1, fget=2)\n",
    );
    await reported(9);
    const diagnostics = diagnosticsFor(PATH);
    for (const diagnostic of diagnostics) {
      expect(diagnostic).toMatchObject({ severity: "warning", source: "Python", code: ID });
    }
    expect(diagnostics.map((d) => d.message).sort()).toEqual(
      [
        "Getter signature should be (self)",
        "Getter should return or yield something",
        "Setter signature should be (self, value)",
        "Setter should not return a value",
        "Deleter signature should be (self)",
        "Deleter should not return a value",
        "Names of function and decorator don't match; property accessor is not created",
        "The doc parameter should be a string",
        "Strange argument; a callable is expected",
      ].sort(),
    );
  });

  it("reports a name mismatch on the decorator range", async () => {
    mount("class C:\n    @x.setter\n    def y(self, value):\n        pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 1, col: 4 }, end: { line: 1, col: 13 } },
        severity: "warning",
        message: "Names of function and decorator don't match; property accessor is not created",
        code: ID,
      },
    ]);
  });

  it("reports a getter without an exit point", async () => {
    mount("class C:\n    @property\n    def x(self):\n        pass\n");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 2, col: 8 }, end: { line: 2, col: 9 } },
        severity: "warning",
        message: "Getter should return or yield something",
        code: ID,
      },
    ]);
  });

  it.each([
    [
      "getter",
      "class C:\n    @property\n    def x(self, other) -> int:\n        return 1\n",
      "class C:\n    @property\n    def x(self) -> int:\n        return 1\n",
    ],
    [
      "setter",
      "class C:\n    @x.setter\n    def x(self, v, w):\n        pass\n",
      "class C:\n    @x.setter\n    def x(self, v):\n        pass\n",
    ],
    [
      "deleter",
      "class C:\n    @x.deleter\n    def x(self, other):\n        pass\n",
      "class C:\n    @x.deleter\n    def x(self):\n        pass\n",
    ],
  ])("rewrites the %s signature from the quick fix", async (_name, source, expected) => {
    const view = mount(source);
    await reported();
    const nameAt = source.indexOf("def x(") + 4;
    view.dispatch({ selection: { anchor: nameAt } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Update parameters"]);
    const fixes = contributedQuickFixes(view, nameAt, nameAt + 1);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ label: "Update parameters", quickFix: true });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe(expected);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  });

  it("offers no quick fix when the parameter list has a comment", async () => {
    const source = "class C:\n    @property\n    def x(self,  # note\n          other):\n        return 1\n";
    const view = mount(source);
    await reported();
    const nameAt = source.indexOf("def x(") + 4;
    view.dispatch({ selection: { anchor: nameAt } });
    expect(contributedIntentions(view)).toEqual([]);
    expect(contributedQuickFixes(view, nameAt, nameAt + 1)).toEqual([]);
  });

  it("does not offer fixes in a read-only editor", async () => {
    const source = "class C:\n    @property\n    def x(self, other):\n        return 1\n";
    const view = mount(source, [EditorState.readOnly.of(true)]);
    await reported();
    const nameAt = source.indexOf("def x(") + 4;
    view.dispatch({ selection: { anchor: nameAt } });
    expect(contributedQuickFixes(view, nameAt, nameAt + 1)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("does not apply a stale fix after the document changes", async () => {
    const source = "class C:\n    @property\n    def x(self, other):\n        return 1\n";
    const view = mount(source);
    await reported();
    const nameAt = source.indexOf("def x(") + 4;
    const [stale] = contributedQuickFixes(view, nameAt, nameAt + 1);
    expect(stale).toBeDefined();
    view.dispatch({ changes: { from: nameAt, to: nameAt + 1, insert: "y" } });
    expect(contributedQuickFixes(view, nameAt, nameAt + 1)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toContain("def y(self, other)");
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    profile({ [ID]: { enabled: false } });
    mount("class C:\n    @property\n    def x(self):\n        pass\n");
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

  it("drops findings covered by a PyPropertyDefinition noinspection comment", async () => {
    docPythonFacts.mockResolvedValue(
      ok({
        classes: [],
        shadowings: [],
        suppressions: [
          {
            ids: ["PyPropertyDefinition"],
            range: { start: { line: 0, col: 0 }, end: { line: 4, col: 0 } },
          },
        ],
      }),
    );
    mount(
      "class A:\n" +
        "    @property\n" +
        "    def x(self):\n" +
        "        pass\n" +
        "\n" +
        "class B:\n" +
        "    @property\n" +
        "    def y(self):\n" +
        "        pass\n",
    );
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        range: { start: { line: 7, col: 8 }, end: { line: 7, col: 9 } },
        message: "Getter should return or yield something",
        code: ID,
      },
    ]);
  });

  it("only applies to editable, non-virtual Python documents", () => {
    expect(pythonPropertyDefinitionExtension({ ...ctx, language: "typescript" })).toEqual([]);
    expect(pythonPropertyDefinitionExtension({ ...ctx, virtual: true })).toEqual([]);
    expect(pythonPropertyDefinitionExtension({ ...ctx, readOnly: true })).toEqual([]);
    expect(pythonPropertyDefinitionExtension({ ...ctx, doc: -1 })).toEqual([]);
    expect(pythonPropertyDefinitionExtension(ctx)).not.toEqual([]);
  });
});
