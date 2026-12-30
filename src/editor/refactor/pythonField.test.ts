import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Extension } from "@codemirror/state";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, redo, undo } from "@codemirror/commands";
import type { SyntaxNode as LezerNode, Tree } from "@lezer/common";
import { languages } from "@codemirror/language-data";
import type { ExpressionAt, NodeAt, Range, StructuralRanges, SyntaxNode } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";

// --- the real Python Lezer tree behind a tree-sitter-shaped structure mock --------

const EXPRESSIONS = new Set([
  "VariableName",
  "Number",
  "String",
  "ContinuedString",
  "FormatString",
  "Boolean",
  "None",
  "Ellipsis",
  "BinaryExpression",
  "UnaryExpression",
  "AwaitExpression",
  "CallExpression",
  "MemberExpression",
  "ParenthesizedExpression",
  "TupleExpression",
  "ArrayExpression",
  "DictionaryExpression",
  "SetExpression",
  "ConditionalExpression",
  "LambdaExpression",
  "NamedExpression",
  "YieldExpression",
  "ComprehensionExpression",
  "ArrayComprehensionExpression",
  "DictionaryComprehensionExpression",
  "SetComprehensionExpression",
]);

const KINDS: Record<string, string> = {
  VariableName: "identifier",
  PropertyName: "identifier",
  Number: "integer",
  String: "string",
  ContinuedString: "string",
  FormatString: "string",
  Boolean: "boolean",
  None: "none",
  Ellipsis: "ellipsis",
  BinaryExpression: "binary_operator",
  UnaryExpression: "unary_operator",
  AwaitExpression: "await",
  CallExpression: "call",
  MemberExpression: "attribute",
  ParenthesizedExpression: "parenthesized_expression",
  TupleExpression: "tuple",
  ArrayExpression: "list",
  DictionaryExpression: "dictionary",
  SetExpression: "set",
  ConditionalExpression: "conditional_expression",
  LambdaExpression: "lambda",
  NamedExpression: "named_expression",
  YieldExpression: "yield",
  ComprehensionExpression: "list_comprehension",
  ArrayComprehensionExpression: "list_comprehension",
  DictionaryComprehensionExpression: "dictionary_comprehension",
  SetComprehensionExpression: "set_comprehension",
  ReturnStatement: "return_statement",
  ExpressionStatement: "expression_statement",
  AssignStatement: "assignment",
  IfStatement: "if_statement",
  WhileStatement: "while_statement",
  ForStatement: "for_statement",
  TryStatement: "try_statement",
  WithStatement: "with_statement",
  MatchStatement: "match_statement",
  AssertStatement: "assert_statement",
  FunctionDefinition: "function_definition",
  ClassDefinition: "class_definition",
  DecoratedStatement: "decorated_definition",
  Body: "block",
  Script: "module",
  ArgList: "argument_list",
  ParamList: "parameters",
  YieldStatement: "yield",
  ImportStatement: "import_statement",
};

function kindOf(name: string): string {
  return KINDS[name] ?? name.toLowerCase();
}

function lezerChildren(node: LezerNode): LezerNode[] {
  const out: LezerNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function subtreeHasError(node: LezerNode): boolean {
  if (node.type?.isError || node.name === "⚠") return true;
  return lezerChildren(node).some(subtreeHasError);
}

function posOf(doc: Text, off: number) {
  const line = doc.lineAt(off);
  return { line: line.number - 1, col: off - line.from };
}

function rangeOf(doc: Text, from: number, to: number): Range {
  return { start: posOf(doc, from), end: posOf(doc, to) };
}

function offsetOf(doc: Text, p: { line: number; col: number }): number {
  const line = doc.line(p.line + 1);
  return line.from + Math.min(p.col, line.length);
}

function toSyntax(doc: Text, node: LezerNode): SyntaxNode {
  const error = !!node.type?.isError || node.name === "⚠";
  return {
    kind: kindOf(node.name),
    range: rangeOf(doc, node.from, node.to),
    field: null,
    named: true,
    error,
    missing: false,
    hasError: error || subtreeHasError(node),
  };
}

let activeView: EditorView | null = null;

let parsed: { doc: Text; tree: Tree } | null = null;

/** Parsed apart from the editor, as the structure service does: the editor's own tree stays as far as it got. */
function currentTree(): Tree {
  if (!activeView) throw new Error("no active view");
  const { doc } = activeView.state;
  if (parsed?.doc !== doc) parsed = { doc, tree: python.parser.parse(doc.toString()) };
  return parsed.tree;
}

function findExactExpression(tree: Tree, from: number, to: number): LezerNode | null {
  let found: LezerNode | null = null;
  const visit = (node: LezerNode) => {
    if (found || node.to < from || node.from > to) return;
    if (node.from === from && node.to === to && EXPRESSIONS.has(node.name)) {
      found = node;
      return;
    }
    for (const child of lezerChildren(node)) visit(child);
  };
  visit(tree.topNode);
  return found;
}

function findCoveringExpression(tree: Tree, from: number, to: number): LezerNode | null {
  let best: LezerNode | null = null;
  let size = Infinity;
  const visit = (node: LezerNode) => {
    if (node.to < from || node.from > to) return;
    if (EXPRESSIONS.has(node.name) && node.from <= from && node.to >= to) {
      const span = node.to - node.from;
      if (span < size) {
        size = span;
        best = node;
      }
    }
    for (const child of lezerChildren(node)) visit(child);
  };
  visit(tree.topNode);
  return best;
}

function expressionAtDoc(doc: Text, range: Range): ExpressionAt {
  let from = offsetOf(doc, range.start);
  let to = offsetOf(doc, range.end);
  if (from < to) {
    while (from < to && /\s/.test(doc.sliceString(from, from + 1))) from++;
    while (to > from && /\s/.test(doc.sliceString(to - 1, to))) to--;
  }
  const tree = currentTree();
  let expression: LezerNode | null = null;
  let exact = false;
  if (from === to) {
    for (const side of [1, -1] as const) {
      let node: LezerNode | null = tree.resolveInner(from, side);
      while (node && !EXPRESSIONS.has(node.name)) node = node.parent;
      if (node) {
        expression = node;
        break;
      }
    }
  } else {
    const found = findExactExpression(tree, from, to);
    exact = !!found;
    expression = found ?? findCoveringExpression(tree, from, to);
  }
  const candidates: SyntaxNode[] = [];
  for (let node = expression; node; node = node.parent) {
    if (!EXPRESSIONS.has(node.name)) continue;
    const converted = toSyntax(doc, node);
    const last = candidates[candidates.length - 1]?.range;
    if (!last || last.start.line !== converted.range.start.line || last.start.col !== converted.range.start.col)
      candidates.push(converted);
  }
  let statementNode: LezerNode | null = null;
  for (let node = expression; node; node = node.parent) {
    const parent = node.parent;
    if (parent?.name === "Body" && node.name !== "Body" && node.name !== ":" && node.name !== "Comment") {
      statementNode = node;
      break;
    }
  }
  let functionBoundaryNode: LezerNode | null = null;
  if (statementNode) {
    for (let node = expression?.parent; node && node !== statementNode; node = node.parent) {
      if (node.name === "LambdaExpression" || node.name === "FunctionDefinition") {
        functionBoundaryNode = node;
        break;
      }
    }
  }
  let blockNode: LezerNode | null = null;
  if (statementNode && statementNode.parent?.name === "Body") blockNode = statementNode.parent;
  return {
    expression: expression ? toSyntax(doc, expression) : null,
    exact,
    candidates,
    statement: statementNode ? toSyntax(doc, statementNode) : null,
    block: blockNode ? toSyntax(doc, blockNode) : null,
    functionBoundary: functionBoundaryNode ? toSyntax(doc, functionBoundaryNode) : null,
    hasError: !!(expression && subtreeHasError(expression)) || !!(statementNode && subtreeHasError(statementNode)),
  };
}

function nodeAtDoc(doc: Text, range: Range): NodeAt | null {
  const from = offsetOf(doc, range.start);
  const to = offsetOf(doc, range.end);
  let best: LezerNode | null = null;
  let size = Infinity;
  const visit = (node: LezerNode) => {
    if (node.to < from || node.from > to) return;
    if (node.from <= from && node.to >= to) {
      const span = node.to - node.from;
      // Like tree-sitter's named_descendant_for_byte_range: among equal spans the innermost named node wins.
      if (span <= size) {
        size = span;
        best = node;
      }
    }
    for (const child of lezerChildren(node)) visit(child);
  };
  visit(currentTree().topNode);
  const found = best as LezerNode | null;
  if (!found) return null;
  const ancestors: SyntaxNode[] = [];
  for (let node = found.parent; node; node = node.parent) ancestors.push(toSyntax(doc, node));
  return { node: toSyntax(doc, found), ancestors };
}

function identifiersDoc(doc: Text, name: string) {
  const out: { range: Range; kind: string; qualified: boolean }[] = [];
  const visit = (node: LezerNode) => {
    if (
      (node.name === "VariableName" || node.name === "PropertyName") &&
      doc.sliceString(node.from, node.to) === name
    ) {
      out.push({
        range: rangeOf(doc, node.from, node.to),
        kind: "identifier",
        qualified: node.name === "PropertyName" || doc.sliceString(Math.max(0, node.from - 1), node.from) === ".",
      });
    }
    for (const child of lezerChildren(node)) visit(child);
  };
  visit(currentTree().topNode);
  return out;
}

const structureMock = {
  support: vi.fn(async () => ({ tree: true, locals: false })),
  expressionAt: vi.fn(async (_doc: number, range: Range) => expressionAtDoc(activeView!.state.doc, range)),
  syntaxErrors: vi.fn(async () => ({ errors: [], truncated: false })),
  nodeAt: vi.fn(async (_doc: number, range: Range) => nodeAtDoc(activeView!.state.doc, range)),
  identifiers: vi.fn(async (_doc: number, name: string) => identifiersDoc(activeView!.state.doc, name)),
  locals: vi.fn(async () => ({ status: "noIdentifier" as const })),
  structuralRanges: vi.fn(async () => null as unknown as StructuralRanges),
};

vi.mock("@/editor/structure", () => ({ structure: structureMock }));
const showHint = vi.fn();
vi.mock("@/editor/lsp/hint", () => ({ showHint }));

const { introduceFallback } = await import("./introduce");
const { canIntroducePythonField } = await import("./pythonField");
const { useLspPopup } = await import("@/editor/lsp/popupStore");
const { lspDoc } = await import("@/editor/lsp/lsp");

// --- editor and popup helpers ------------------------------------------------------

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 1, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

function makeState(
  doc: string,
  selection: { from: number; to?: number },
  context: EditorDocContext = ctx,
  extensions: Extension[] = [],
) {
  return completedSyntaxState(
    EditorState.create({
      doc,
      selection: { anchor: selection.from, head: selection.to ?? selection.from },
      extensions: [python, lspDoc.of(context), history(), ...extensions],
    }),
  );
}

function selectionOf(doc: string, needle: string, nth = 0) {
  let at = -1;
  for (let i = 0; i <= nth; i++) at = doc.indexOf(needle, at + 1);
  if (at < 0) throw new Error(`missing ${JSON.stringify(needle)}`);
  return { from: at, to: at + needle.length };
}

function viewWith(doc: string, needle: string, nth = 0, context: EditorDocContext = ctx) {
  const view = new EditorView({ state: makeState(doc, selectionOf(doc, needle, nth), context) });
  activeView = view;
  views.push(view);
  return view;
}

const popup = () => useLspPopup.getState().popup;

async function pick(id: string) {
  const p = popup();
  if (p?.kind !== "list") throw new Error(`no list popup: ${JSON.stringify(p)}`);
  useLspPopup.setState({ popup: null });
  await p.items.find((i) => i.id === id)!.run();
  await new Promise((r) => setTimeout(r, 0));
}

async function submitName(name: string) {
  const p = popup();
  if (p?.kind !== "rename") throw new Error(`no name popup: ${JSON.stringify(p)}`);
  useLspPopup.setState({ popup: null });
  p.onSubmit(name);
  await new Promise((r) => setTimeout(r, 0));
}

function closeName() {
  const p = popup();
  if (p?.kind !== "rename") throw new Error(`no name popup: ${JSON.stringify(p)}`);
  useLspPopup.setState({ popup: null });
}

async function runField(view: EditorView, reason: "notReady" | "empty" = "notReady") {
  expect(await introduceFallback(view, "field", reason)).toBe(true);
}

beforeEach(() => {
  showHint.mockClear();
  useLspPopup.setState({ popup: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  activeView = null;
  parsed = null;
  useLspPopup.setState({ popup: null });
  showHint.mockClear();
});

describe("Python Introduce Field", () => {
  it("inserts in __init__ after its docstring, replaces the expression and renames in one undo step", async () => {
    const src =
      'class C:\n    def __init__(self, value):\n        """Init."""\n        self.value = value\n\n' +
      "    def compute(self):\n        return self.value * 2\n";
    const v = viewWith(src, "self.value * 2");
    await runField(v);
    const p = popup();
    expect(p).toMatchObject({
      kind: "rename",
      title: "Name for the new field",
      initial: "value1",
      note: "Based on syntax (language server not ready)",
    });
    await submitName("double");
    const expected =
      'class C:\n    def __init__(self, value):\n        """Init."""\n        self.value = value\n        self.double = self.value * 2\n\n' +
      "    def compute(self):\n        return self.double\n";
    expect(v.state.doc.toString()).toBe(expected);
    expect(undo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(src);
    expect(redo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(expected);
  });

  it("offers all occurrences inside the method, renames the field, and keeps one undo step", async () => {
    const src =
      'class C:\n    def __init__(self, seed):\n        """Init."""\n        self.seed = seed\n\n' +
      "    def load(self):\n        first = self.make_data()\n        return self.make_data()\n\n" +
      "    def dump(self):\n        return self.make_data()\n";
    const v = viewWith(src, "self.make_data()", 0);
    await runField(v, "empty");
    const chooser = popup();
    expect(chooser).toMatchObject({ kind: "list", title: "Multiple occurrences found" });
    expect(chooser?.kind === "list" && chooser.items.map((i) => i.label)).toEqual([
      "Replace this occurrence only",
      "Replace all 2 occurrences",
    ]);
    await pick("all");
    expect(popup()).toMatchObject({
      kind: "rename",
      title: "Name for the new field",
      initial: "data",
      note: "Based on syntax",
    });
    await submitName("payload");
    const expected =
      'class C:\n    def __init__(self, seed):\n        """Init."""\n        self.payload = self.make_data()\n        self.seed = seed\n\n' +
      "    def load(self):\n        first = self.payload\n        return self.payload\n\n" +
      "    def dump(self):\n        return self.make_data()\n";
    expect(v.state.doc.toString()).toBe(expected);
    expect(showHint).not.toHaveBeenCalled();
    expect(undo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(src);
    expect(redo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(expected);
  });

  it("replaces only the selected occurrence and inserts before pass without an init docstring", async () => {
    const src =
      "class C:\n    def __init__(self):\n        pass\n\n" +
      "    def load(self):\n        a = self.get()\n        return self.get()\n";
    const v = viewWith(src, "self.get()", 0);
    await runField(v);
    expect(popup()).toMatchObject({ kind: "list", title: "Multiple occurrences found" });
    await pick("one");
    expect(popup()).toMatchObject({ kind: "rename", initial: "value" });
    closeName();
    expect(v.state.doc.toString()).toBe(
      "class C:\n    def __init__(self):\n        self.value = self.get()\n        pass\n\n" +
        "    def load(self):\n        a = self.value\n        return self.get()\n",
    );
  });

  it("replaces a bare expression statement in another method", async () => {
    const src =
      "class C:\n    def __init__(self):\n        pass\n\n" + "    def run(self):\n        self.get_value()\n";
    const v = viewWith(src, "self.get_value()");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "value" });
    closeName();
    expect(v.state.doc.toString()).toBe(
      "class C:\n    def __init__(self):\n        self.value = self.get_value()\n        pass\n\n" +
        "    def run(self):\n        self.value\n",
    );
  });

  it("inserts before the statement containing an expression in __init__ and preserves earlier statements", async () => {
    const src =
      "class C:\n    def __init__(self, items):\n        self.items = items\n        log(items)\n        self.count = len(items)\n";
    const v = viewWith(src, "len(items)");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "value" });
    await submitName("size");
    expect(v.state.doc.toString()).toBe(
      "class C:\n    def __init__(self, items):\n        self.items = items\n        log(items)\n        self.size = len(items)\n        self.count = self.size\n",
    );
  });

  it("replaces a bare expression statement in __init__", async () => {
    const src = "class C:\n    def __init__(self):\n        self.get_value()\n";
    const v = viewWith(src, "self.get_value()");
    await runField(v);
    closeName();
    expect(v.state.doc.toString()).toBe(
      "class C:\n    def __init__(self):\n        self.value = self.get_value()\n        self.value\n",
    );
  });

  it("refuses an expression in __init__ evaluated conditionally", async () => {
    const src = "class C:\n    def __init__(self, flag):\n        if flag:\n            log(self.get_value())\n";
    const v = viewWith(src, "self.get_value()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(
      v,
      "Cannot perform refactoring: the expression is evaluated conditionally or repeatedly by its statement",
    );
    expect(v.state.doc.toString()).toBe(src);
    expect(popup()).toBeNull();
  });

  it("refuses an expression in __init__ after another statement on the same line", async () => {
    const src = "class C:\n    def __init__(self):\n        first = 1; self.count = self.get_value()\n";
    const v = viewWith(src, "self.get_value()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(
      v,
      "Cannot perform refactoring: multiple statements on one line are not supported",
    );
    expect(v.state.doc.toString()).toBe(src);
  });

  it("refuses an expression in __init__ after code in the statement may have run first", async () => {
    const src = "class C:\n    def __init__(self):\n        sink(side_effect(), self.get_value())\n";
    const v = viewWith(src, "self.get_value()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(
      v,
      "Cannot perform refactoring: code before the expression in its statement may run first or change its value",
    );
    expect(v.state.doc.toString()).toBe(src);
  });

  it("creates __init__ before the first method, including its decorators", async () => {
    const src =
      "class C:\n    x = 1\n\n    @property\n    def value(self):\n        return self.compute_total()\n\n" +
      "    def other(self):\n        return 2\n";
    const v = viewWith(src, "self.compute_total()");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", title: "Name for the new field", initial: "total" });
    closeName();
    expect(v.state.doc.toString()).toBe(
      "class C:\n    x = 1\n\n    def __init__(self):\n        self.total = self.compute_total()\n\n" +
        "    @property\n    def value(self):\n        return self.total\n\n" +
        "    def other(self):\n        return 2\n",
    );
  });

  it.each([
    [
      "object base and docstring/pass body",
      'class C(object):\n    """Doc."""\n    pass\n\n    def run(self):\n        return self.get_total()\n',
      'class C(object):\n    """Doc."""\n    pass\n\n    def __init__(self):\n        self.total = self.get_total()\n\n    def run(self):\n        return self.total\n',
    ],
    [
      "pass body",
      "class C:\n    pass\n\n    def run(self):\n        return self.get_total()\n",
      "class C:\n    pass\n\n    def __init__(self):\n        self.total = self.get_total()\n\n    def run(self):\n        return self.total\n",
    ],
  ])("creates __init__ in a safe class with %s", async (_name, src, expected) => {
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "total" });
    closeName();
    expect(v.state.doc.toString()).toBe(expected);
  });

  it.each([
    [
      "a non-object base",
      "class C(Base):\n    def run(self):\n        return self.get_total()\n",
      "base other than object",
    ],
    [
      "a metaclass",
      "class C(metaclass=Meta):\n    def run(self):\n        return self.get_total()\n",
      "has a metaclass",
    ],
  ])("refuses to create __init__ for %s", async (_name, src, expected) => {
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringContaining(expected));
    expect(v.state.doc.toString()).toBe(src);
  });

  it.each([
    ["a dataclass", "@dataclass\nclass C:\n    def run(self):\n        return self.get_total()\n"],
    ["attrs", "@define\nclass C:\n    def run(self):\n        return self.get_total()\n"],
    ["an enum", "class C(Enum):\n    def run(self):\n        return self.get_total()\n"],
    ["a named tuple", "class C(NamedTuple):\n    def run(self):\n        return self.get_total()\n"],
    ["a typed dict", "class C(TypedDict):\n    def run(self):\n        return self.get_total()\n"],
    ["a pydantic model", "class C(BaseModel):\n    def run(self):\n        return self.get_total()\n"],
    ["a struct", "class C(Struct):\n    def run(self):\n        return self.get_total()\n"],
    [
      "a dataclass with existing __init__",
      "@dataclass\nclass C:\n    def __init__(self):\n        self.a = 1\n\n    def run(self):\n        return self.get_total()\n",
    ],
  ])("refuses a class that generates its own __init__: %s", async (_name, src) => {
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringMatching(/generates its own __init__/));
    expect(v.state.doc.toString()).toBe(src);
  });

  it("refuses a class defining __slots__", async () => {
    const src = "class C:\n    __slots__ = ()\n    def run(self):\n        return self.get_total()\n";
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringMatching(/defines __slots__/));
    expect(v.state.doc.toString()).toBe(src);

    showHint.mockClear();
    const existing =
      "class C:\n    __slots__ = ()\n    def __init__(self):\n        pass\n\n    def run(self):\n        return self.get_total()\n";
    const e = viewWith(existing, "self.get_total()");
    await runField(e);
    expect(showHint).toHaveBeenCalledWith(e, expect.stringMatching(/defines __slots__/));
    expect(e.state.doc.toString()).toBe(existing);
  });

  it("inserts after a parenthesized document string", async () => {
    const src =
      'class C:\n    def __init__(self):\n        ("Init.")\n        pass\n\n' +
      "    def run(self):\n        return self.get_value()\n";
    const v = viewWith(src, "self.get_value()");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "value" });
    closeName();
    expect(v.state.doc.toString()).toBe(
      'class C:\n    def __init__(self):\n        ("Init.")\n        self.value = self.get_value()\n        pass\n\n' +
        "    def run(self):\n        return self.value\n",
    );
  });

  it("refuses a one-line __init__", async () => {
    const src = "class C:\n    def __init__(self): pass\n    def run(self):\n        return self.get_total()\n";
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringMatching(/one-line __init__/));
    expect(v.state.doc.toString()).toBe(src);
  });

  it.each([
    ["outside a class", "def run():\n    return self.get_total()\n", "not inside a class method"],
    ["in the class body", "class C:\n    value = self.get_total()\n", "not inside a method"],
  ])("refuses an expression %s", async (_name, src, expected) => {
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringContaining(expected));
    expect(v.state.doc.toString()).toBe(src);
  });

  it("refuses nested functions and nested classes", async () => {
    const nestedFn =
      "class C:\n    def run(self):\n        def inner():\n            return self.get_total()\n        return inner()\n";
    const f = viewWith(nestedFn, "self.get_total()");
    await runField(f);
    expect(showHint).toHaveBeenCalledWith(f, expect.stringMatching(/nested functions are not supported/));

    showHint.mockClear();
    const nestedClass = "class Outer:\n    class Inner:\n        def run(self):\n            return self.get_total()\n";
    const c = viewWith(nestedClass, "self.get_total()");
    await runField(c);
    expect(showHint).toHaveBeenCalledWith(c, expect.stringMatching(/nested classes are not supported/));
  });

  it.each([
    ["@staticmethod", "@staticmethod\n"],
    ["@classmethod", "@classmethod\n"],
  ])("refuses %s methods", async (_name, decorator) => {
    const src = `class C:\n    ${decorator}    def run(self):\n        return self.get_total()\n`;
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringMatching(/static and class methods are not supported/));
    expect(v.state.doc.toString()).toBe(src);
  });

  it("refuses async methods", async () => {
    const src = "class C:\n    async def run(self):\n        return self.get_total()\n";
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringMatching(/async methods are not supported/));
  });

  it.each([
    ["no parameters", "class C:\n    def run():\n        return self.get_total()\n"],
    ["*args", "class C:\n    def run(*args):\n        return self.get_total()\n"],
  ])("refuses a method with %s", async (_name, src) => {
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringMatching(/method has no receiver parameter/));
  });

  it("refuses a receiver mismatch with __init__", async () => {
    const src =
      "class C:\n    def __init__(this):\n        this.a = 1\n\n    def run(self):\n        return self.get_total()\n";
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringMatching(/uses 'this' as its receiver, not 'self'/));
  });

  it("supports a custom receiver", async () => {
    const src =
      "class C:\n    def __init__(this):\n        this.a = 1\n\n    def run(this):\n        return this.get_total()\n";
    const v = viewWith(src, "this.get_total()");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "total" });
    closeName();
    expect(v.state.doc.toString()).toBe(
      "class C:\n    def __init__(this):\n        this.total = this.get_total()\n        this.a = 1\n\n" +
        "    def run(this):\n        return this.total\n",
    );
  });

  it("supports a custom receiver when it creates __init__", async () => {
    const src = "class C:\n    def run(cls):\n        return cls.get_total()\n";
    const v = viewWith(src, "cls.get_total()");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "total" });
    closeName();
    expect(v.state.doc.toString()).toBe(
      "class C:\n    def __init__(cls):\n        cls.total = cls.get_total()\n\n" +
        "    def run(cls):\n        return cls.total\n",
    );
  });

  it.each([
    [
      "uses a parameter",
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self, item):\n        return self.get_total(item)\n",
    ],
    [
      "uses a local",
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self, item):\n        local = item * 2\n        return self.get_total() + local\n",
    ],
  ])("refuses an expression that %s", async (_name, src) => {
    const needle = "uses a parameter" === _name ? "self.get_total(item)" : "self.get_total() + local";
    const v = viewWith(src, needle);
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(
      v,
      expect.stringMatching(/depends on a local variable or parameter of the method/),
    );
  });

  it("refuses an expression using a receiver attribute assigned in the method", async () => {
    const src =
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self):\n        self.total = self.get_total()\n        return self.total + 1\n";
    const v = viewWith(src, "self.total + 1");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringMatching(/uses a receiver attribute assigned in the method/));
  });

  it("refuses await and yield expressions", async () => {
    const awaited = "class C:\n    async def run(self):\n        return await self.get_total()\n";
    const a = viewWith(awaited, "await self.get_total()");
    await runField(a);
    expect(showHint).toHaveBeenCalledWith(a, expect.stringMatching(/await and yield expressions are not supported/));

    showHint.mockClear();
    const yielded =
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self):\n        yield self.get_total()\n";
    const y = viewWith(yielded, "self.get_total()");
    await runField(y);
    expect(showHint).toHaveBeenCalledWith(y, expect.stringMatching(/await and yield expressions are not supported/));
  });

  it.each([
    ["if", "if flag:\n            log(self.get_total())"],
    ["for", "for item in items:\n            log(self.get_total())"],
    ["while", "while flag:\n            log(self.get_total())"],
    ["try", "try:\n            log(self.get_total())\n        except Exception:\n            pass"],
    ["with", "with open(path):\n            log(self.get_total())"],
    ["match", "match flag:\n            case 1:\n                log(self.get_total())"],
    ["conditional expression", "return self.get_total() if flag else 0"],
    ["short circuit", "return flag and self.get_total()"],
  ])("refuses an expression evaluated conditionally or repeatedly by %s", async (_name, body) => {
    const src =
      "class C:\n    def __init__(self):\n        pass\n\n" +
      `    def run(self, flag, items, path):\n        ${body}\n`;
    const v = viewWith(src, "self.get_total()");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(
      v,
      "Cannot perform refactoring: the expression is evaluated conditionally or repeatedly by its statement",
    );
    expect(v.state.doc.toString()).toBe(src);
  });

  it("refuses an assignment target", async () => {
    const src =
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self, value):\n        value = self.get_total()\n        return value\n";
    const v = viewWith(src, "value", 1);
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, "Cannot perform refactoring: the expression is assigned to");
    expect(v.state.doc.toString()).toBe(src);
  });

  it("refuses syntax errors", async () => {
    const src = "class C:\n    def f(self):\n        return self.get(]\n";
    const v = viewWith(src, "self.get");
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringMatching(/syntax errors/));
    expect(v.state.doc.toString()).toBe(src);
  });

  it("rejects read-only files in the preflight and in the fallback", async () => {
    const src = "class C:\n    def run(self):\n        return self.get_total()\n";
    const rw = viewWith(src, "self.get_total()");
    expect(canIntroducePythonField(rw)).toBe(true);
    const ro = viewWith(src, "self.get_total()", 0, { ...ctx, readOnly: true });
    expect(canIntroducePythonField(ro)).toBe(false);
    showHint.mockClear();
    expect(await introduceFallback(ro, "field", "notReady")).toBe(true);
    expect(showHint).toHaveBeenCalledWith(ro, "The file is read-only");
    expect(ro.state.doc.toString()).toBe(src);
  });

  it.each(["class", "1bad"])("rejects %s as a field name", async (name) => {
    const src =
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self):\n        return self.get_value()\n";
    const v = viewWith(src, "self.get_value()");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "value" });
    await submitName(name);
    expect(showHint).toHaveBeenCalledWith(v, `'${name}' is not a valid name; kept 'value'`, { tone: "warning" });
    expect(v.state.doc.toString()).toContain("self.value = self.get_value()");
  });

  it("numbers a field name taken on the receiver", async () => {
    const src =
      "class C:\n    def __init__(self):\n        self.l = 1\n        self.value = 2\n\n    def run(self):\n        return self.l\n";
    const v = viewWith(src, "self.l", 1);
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "l1" });
    closeName();
    expect(v.state.doc.toString()).toBe(
      "class C:\n    def __init__(self):\n        self.l = 1\n        self.l1 = self.l\n        self.value = 2\n\n" +
        "    def run(self):\n        return self.l1\n",
    );
  });

  /** `init` and `rest` are the bodies of `__init__(self, a)` and of the class after it. */
  const initClass = (init: string, rest: string, head = "class C:") =>
    `${head}\n    def __init__(self, a):\n        ${init}\n\n    ${rest}\n`;

  it.each([
    [
      "the last change of the attribute",
      "self.x = [a]\n        self.x.append(a)\n        self.y = 1",
      "self.x.append(a)",
    ],
    [
      "a compound statement that sets it",
      "if a:\n            self.x = [a]\n        else:\n            self.x = []",
      "= []",
    ],
    ["a comment on the line", "self.x = [a]  # items\n        self.y = 1", "# items"],
    ["several statements on the line", "self.x = [a]; self.y = 1\n        self.z = 1", "self.y = 1"],
    [
      "a method that sets it",
      "self.reset()\n        self.y = 1\n\n    def reset(self):\n        self.x = []",
      "self.reset()",
    ],
    ["an inherited __init__", "super().__init__(a)\n        self.y = 1", "super().__init__(a)", "class C(Base):"],
    ["a helper that may change it", "self.x = [a]\n        configure(self)\n        self.y = 1", "configure(self)"],
    [
      "a method that changes it",
      "self.x = []\n        self.load()\n        self.y = 1\n\n    def load(self):\n        self.x.append(1)",
      "self.load()",
    ],
    [
      "an inherited method",
      "super().__init__()\n        self.setup()\n        self.y = 1",
      "self.setup()",
      "class C(Base):",
    ],
    ["a helper that gets the receiver", "configure(self)\n        self.y = 1", "configure(self)"],
  ])("puts the field in __init__ after %s", async (_name, init, before, head?: string) => {
    const src = initClass(init, "def run(self):\n        return len(self.x)", head);
    const v = viewWith(src, "len(self.x)");
    await runField(v);
    closeName();
    expect(v.state.doc.toString()).toBe(
      src
        .replace("return len(self.x)", "return self.value")
        .replace(before, `${before}\n        self.value = len(self.x)`),
    );
  });

  it("follows the attributes read by the methods the expression calls", async () => {
    const rest = "def total(self):\n        return self.x + 1\n\n    def run(self):\n        return self.total() * 2";
    const v = viewWith(initClass("self.x = a\n        self.y = 1", rest), "self.total() * 2");
    await runField(v);
    closeName();
    expect(v.state.doc.toString()).toContain("self.x = a\n        self.value = self.total() * 2\n        self.y = 1\n");
  });

  it("puts the field after all attributes when the expression passes the receiver on", async () => {
    const v = viewWith(
      initClass("self.x = a\n        self.y = 1\n        print(a)", "def run(self):\n        return render(self)"),
      "render(self)",
    );
    await runField(v);
    closeName();
    expect(v.state.doc.toString()).toMatch(/self\.y = 1\n {8}self\.\w+ = render\(self\)\n {8}print\(a\)\n/);
  });

  it.each([
    ["an inherited method", "self.read_all()"],
    ["a method of the base class", "super().read()"],
    ["an item of the object", "self['host']"],
    ["an item found by the object", "REGISTRY[self]"],
  ])("puts the field after the attributes when the expression uses %s", async (_name, expr) => {
    const init = "super().__init__(a)\n        self.path = a\n        print(a)";
    const v = viewWith(initClass(init, `def run(self):\n        return ${expr}`, "class C(Base):"), expr);
    await runField(v);
    closeName();
    expect(v.state.doc.toString()).toMatch(/self\.path = a\n {8}self\.\w+ = .*\n {8}print\(a\)\n/);
  });

  it("accepts a keyword argument named like a parameter of __init__", async () => {
    const v = viewWith(initClass("pass", "def run(self):\n        return Foo(a=1)"), "Foo(a=1)");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename" });
  });

  it("puts the field after code that may call a method it gets", async () => {
    const rest = "def add(self, v):\n        self.x.append(v)\n\n    def run(self):\n        return len(self.x)";
    const v = viewWith(initClass("self.x = []\n        a.walk(self.add)\n        self.y = 1", rest), "len(self.x)");
    await runField(v);
    closeName();
    expect(v.state.doc.toString()).toContain(
      "a.walk(self.add)\n        self.value = len(self.x)\n        self.y = 1\n",
    );
  });

  it("follows a method the expression passes on", async () => {
    const rest =
      "def rank(self, v):\n        return self.x[v]\n\n    def run(self):\n        return sorted(DATA, key=self.rank)";
    const v = viewWith(initClass("self.x = a\n        self.y = 1", rest), "sorted(DATA, key=self.rank)");
    await runField(v);
    closeName();
    expect(v.state.doc.toString()).toMatch(/self\.x = a\n {8}self\.\w+ = sorted\(DATA, key=self\.rank\)\n {8}self\.y/);
  });

  it("keeps the start of __init__ for a class attribute it leaves alone", async () => {
    const rest = "RATE = 3\n\n    def run(self):\n        return self.RATE * 2";
    const v = viewWith(initClass("super().__init__()\n        self.run()", rest, "class C(Base):"), "self.RATE * 2");
    await runField(v);
    closeName();
    expect(v.state.doc.toString()).toMatch(/__init__\(self, a\):\n {8}self\.\w+ = self\.RATE \* 2\n {8}super/);
  });

  it.each([
    [
      "a property setter sets",
      "self.p = a",
      "@property\n    def p(self):\n        return self.x\n\n    @p.setter\n    def p(self, v):\n        self.x = v",
      "self.x + 1",
    ],
    [
      "__new__ sets",
      "pass",
      "def __new__(cls, a):\n        obj = super().__new__(cls)\n        obj.x = 1\n        return obj",
      "self.x + 1",
    ],
    ["the class body imports", "pass", "from m import x", "self.x + 1"],
    ["shares a name with a module __init__ imports from", "from json import loads", "y = 1", "json.dumps(1)"],
    ["shares a name with a comprehension variable of __init__", "self.y = [c for c in a]", "z = 1", "c + 1"],
  ])("accepts a name that %s", async (_name, init, member, expr) => {
    const rest = `${member}\n\n    def load(self):\n        self.x = 2\n\n    def run(self):\n        return ${expr}`;
    const v = viewWith(initClass(init, rest), expr);
    await runField(v);
    expect(showHint).not.toHaveBeenCalled();
    expect(popup()).toMatchObject({ kind: "rename" });
  });

  it("ignores attributes of other objects", async () => {
    const v = viewWith(
      initClass("self.x = a\n        a.y = 1", "y = 3\n\n    def run(self):\n        return self.y + 1"),
      "self.y + 1",
    );
    await runField(v);
    closeName();
    expect(v.state.doc.toString()).toMatch(/__init__\(self, a\):\n {8}self\.\w+ = self\.y \+ 1\n {8}self\.x = a\n/);
  });

  it.each([
    [
      "a parameter of __init__ has a name it uses",
      "pass",
      "def run(self):\n        return len(a)",
      "'a' is a local variable",
    ],
    [
      "a local variable of __init__ has a name it uses",
      "x = 1",
      "def run(self):\n        return len(x)",
      "'x' is a local variable",
    ],
    [
      "only another method sets the attribute",
      "pass",
      "def load(self):\n        self.x = []\n\n    def run(self):\n        return len(self.x)",
      "'self.x', which __init__ does not set",
    ],
    ...[
      ["registers the method that sets the attribute", "a.on_click(self.load)"],
      ["sets the attribute in a callback", "def cb():\n            self.x = []\n        a.on(cb)"],
      ["only mentions __init__ in a string", "log('C.__init__')"],
      ["only declares the attribute", "self.x: list[int]"],
      ["calls a static method", "self.fmt(a)"],
    ].map(([name, init]) => [
      `__init__ ${name}`,
      init!,
      "@staticmethod\n    def fmt(v):\n        return str(v)\n\n    def load(self):\n        self.x = []\n\n    def run(self):\n        return len(self.x)",
      "'self.x', which __init__ does not set",
    ]),
    [
      "__init__ may return first",
      "if a:\n            return\n        self.x = []",
      "def run(self):\n        return len(self.x)",
      "may return before",
    ],
    [
      "__init__ calls the method first",
      "self.x = []\n        self.start()\n        self.x = [a]",
      "def start(self):\n        self.run()\n\n    def run(self):\n        return len(self.x)",
      "uses 'run' before",
    ],
  ])("refuses the expression when %s", async (_name, init, rest, reason) => {
    const src = initClass(init, rest);
    const v = viewWith(src, rest.slice(rest.lastIndexOf("len(")));
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringContaining(reason));
    expect(v.state.doc.toString()).toBe(src);
  });

  it.each([
    ["the expression", "len(self.x)"],
    ["a method it calls", "self.total() * 2"],
  ])("does not create an __init__ where %s reads an attribute only a method sets", async (_name, expr) => {
    const src =
      "class C:\n    def load(self):\n        self.x = []\n\n    def total(self):\n        return len(self.x)\n\n" +
      `    def run(self):\n        return ${expr}\n`;
    const v = viewWith(src, expr, expr.startsWith("len") ? 1 : 0);
    await runField(v);
    expect(showHint).toHaveBeenCalledWith(v, expect.stringContaining("which __init__ would not set"));
    expect(v.state.doc.toString()).toBe(src);
  });

  it.each([
    ["an operator", "1\n            + 2", true],
    ["adjacent strings", '"a"\n            "b"', true],
    ["the arguments of a call", "max(\n                1, 2)", false],
    ["a multi-line string", '"""a\nb"""', false],
  ])("keeps a value split over lines by %s valid", async (_name, value, parentheses) => {
    const src = `class C:\n    def run(self):\n        return (\n            ${value}\n        )\n`;
    const v = viewWith(src, value);
    await runField(v);
    if (popup()?.kind === "list") await pick("one");
    closeName();
    expect(v.state.doc.toString()).toContain(` = ${parentheses ? `(${value})` : value}\n`);
  });

  it("suggests a field name, not a constant name", async () => {
    const src = 'class C:\n    def __init__(self):\n        pass\n\n    def run(self):\n        return "hello"\n';
    const v = viewWith(src, '"hello"');
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "hello" });
    closeName();
    expect(v.state.doc.toString()).toBe(
      'class C:\n    def __init__(self):\n        self.hello = "hello"\n        pass\n\n    def run(self):\n        return self.hello\n',
    );
  });

  it("warns when the chosen field name is already used elsewhere in the file", async () => {
    const src =
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self):\n        return self.get_value()\n\n" +
      "    def dump(self):\n        return self.other\n";
    const v = viewWith(src, "self.get_value()");
    await runField(v);
    expect(popup()).toMatchObject({ kind: "rename", initial: "value" });
    await submitName("other");
    expect(showHint).toHaveBeenCalledWith(v, "'other' is also used elsewhere in this file", { tone: "warning" });
    expect(v.state.doc.toString()).toContain("self.other = self.get_value()");
  });

  it("refuses lambdas and comprehensions", async () => {
    const lambda =
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self):\n        return lambda: self.get_total()\n";
    const l = viewWith(lambda, "self.get_total()");
    await runField(l);
    expect(showHint).toHaveBeenCalledWith(l, expect.stringMatching(/lambda/));

    showHint.mockClear();
    const comp =
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self, items):\n        return [self.get_total() for item in items]\n";
    const c = viewWith(comp, "[self.get_total() for item in items]");
    await runField(c);
    expect(showHint).toHaveBeenCalledWith(c, expect.stringMatching(/comprehension/));

    showHint.mockClear();
    const generator =
      "class C:\n    def __init__(self):\n        pass\n\n    def run(self, items):\n        return list(self.get_total() for item in items)\n";
    const g = viewWith(generator, "list(self.get_total() for item in items)");
    await runField(g);
    expect(showHint).toHaveBeenCalledWith(g, expect.stringMatching(/comprehension/));
  });

  /** A class the editor does not parse in one go: `run` at its start, `__init__` at its end. */
  function longClass() {
    const run = "class C:\n    def run(self):\n        return len(self.items)\n\n";
    const between = "    def f(self, a, b):\n        return a[b] + 'abc' * 3\n".repeat(20_000);
    const init = "\n    def __init__(self):\n        self.items = []\n";
    const doc = run + between + init;
    const { from, to } = selectionOf(doc, "len(self.items)");
    const extensions = [python, lspDoc.of(ctx)];
    const view = new EditorView({
      state: EditorState.create({ doc, selection: { anchor: from, head: to }, extensions }),
    });
    activeView = view;
    views.push(view);
    return { view, between, init };
  }

  it("finds __init__ at the end of a long class that is not parsed yet", async () => {
    const { view, between, init } = longClass();
    await runField(view);
    await submitName("size");
    // Not toBe on the whole text: a failure would print it.
    const text = view.state.doc.toString();
    expect(text.replace(between, "")).toBe(
      `class C:\n    def run(self):\n        return self.size\n\n${init}        self.size = len(self.items)\n`,
    );
  });

  it("changes nothing when the text changes while a long class is parsed", async () => {
    const { view } = longClass();
    structureMock.nodeAt.mockImplementationOnce(async (_doc, range) => {
      const found = nodeAtDoc(view.state.doc, range);
      setTimeout(() => view.dispatch({ changes: { from: 0, insert: "\n" } }));
      return found;
    });
    const { length } = view.state.doc;
    await runField(view);
    expect(showHint).toHaveBeenCalledWith(view, "The document changed; invoke the refactoring again");
    expect(popup()).toBeNull();
    expect(view.state.doc.length).toBe(length + 1);
  });
});
