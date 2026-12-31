import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import type { Location, Pos, References, TextEdit, WorkspaceEdit } from "@/platform/ipc";
import { completedSyntaxState } from "@/test/syntax";

const lspReferences = vi.fn<(...args: unknown[]) => Promise<References>>();
const prepareWorkspaceEdit = vi.fn<(edit: WorkspaceEdit) => Promise<WorkspaceEdit>>(async (edit) => edit);
const applyWorkspaceEdit = vi.fn<(edit: WorkspaceEdit) => Promise<null>>(async () => null);
const readManyFileLines = vi.fn<(paths: readonly string[]) => Promise<Map<string, string[] | null>>>(
  async () => new Map<string, string[] | null>(),
);
const showHint = vi.fn();
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: { ...actual.commands, lspReferences, prepareWorkspaceEdit, applyWorkspaceEdit },
  };
});
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("../../lsp", async (orig) => ({
  ...(await orig<typeof import("../../lsp")>()),
  lspRequest: (run: () => Promise<unknown>) => run(),
}));
vi.mock("../../files", async (orig) => ({
  ...(await orig<typeof import("../../files")>()),
  readManyFileLines: (paths: readonly string[]) => readManyFileLines(paths),
}));
vi.mock("../../hint", async (orig) => ({
  ...(await orig<typeof import("../../hint")>()),
  showHint: (...args: unknown[]) => showHint(...args),
}));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const { pythonMethodToPropertyIntentions } = await import("./methodToProperty");
const { lspDoc } = await import("../../lsp");
const { languageSemantics } = await import("../languages");
await import("./index");

const LABEL = "Convert method to property";
const OWN = "/p/a.py";
const B = "/p/b.py";
const Z = "/p/z.pyi";
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.restoreAllMocks();
});

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  uiMode?: string;
  crlf?: boolean;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(
  marked: string,
  { readOnly = false, stateReadOnly = false, uiMode = "Python", crlf = false }: MountOptions = {},
) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: OWN, language: "python", uiMode, readOnly };
  const logical = (text: string) => (crlf ? text.replace(/\r\n/g, "\n") : text).length;
  const anchor = logical(parts[0]!);
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + logical(parts[1]!) : anchor },
    extensions: [
      python,
      lspDoc.of(ctx),
      ...(stateReadOnly ? [EditorState.readOnly.of(true)] : []),
      ...(crlf ? [EditorState.lineSeparator.of("\r\n")] : []),
    ],
  });
  const view = new EditorView({ state: completedSyntaxState(state) });
  views.push(view);
  return view;
}

const actionOf = (view: EditorView) =>
  pythonMethodToPropertyIntentions(view).find((intention) => intention.id === "python.methodToProperty");

const offered = (marked: string, options: MountOptions = {}) => actionOf(mount(marked, options)) !== undefined;

const pos = (line: number, col: number): Pos => ({ line, col });
const refs = (locations: Location[], incomplete: References["incomplete"] = null): References => ({
  locations,
  incomplete,
});

/** The range of the `nth` "value" on `line` (0-based) of `text`. */
function usageIn(path: string, text: string, line: number, nth = 0): Location {
  const lineText = text.split("\n")[line]!;
  let col = -1;
  for (let i = 0; i <= nth; i++) col = lineText.indexOf("value", col + 1);
  if (col < 0) throw new Error(`no "value" on line ${line + 1}`);
  return { path, range: { start: pos(line, col), end: pos(line, col + "value".length) } };
}

const where = (loc: Location) => `${loc.path}:${loc.range.start.line + 1}:${loc.range.start.col + 1}`;
const notCallHint = (loc: Location) =>
  `Cannot convert 'value' to a property: usage at ${where(loc)} is not a zero-argument member call`;

async function runOn(
  view: EditorView,
  usages: Location[] = [],
  otherFiles: Map<string, string[] | null> = new Map(),
): Promise<void> {
  lspReferences.mockResolvedValue(refs(usages));
  readManyFileLines.mockResolvedValue(otherFiles);
  const action = actionOf(view);
  expect(action).toBeDefined();
  await action!.run();
}

function offsetOf(text: string, p: Pos): number {
  const lines = text.split("\n");
  let at = 0;
  for (let i = 0; i < p.line; i++) at += lines[i]!.length + 1;
  return at + p.col;
}

/** Reconstructs a file's text after applying its sorted edits. */
function applyFileEdits(text: string, edits: readonly TextEdit[]): string {
  let out = "";
  let at = 0;
  for (const edit of edits) {
    const from = offsetOf(text, edit.range.start);
    const to = offsetOf(text, edit.range.end);
    out += text.slice(at, from) + edit.new_text;
    at = to;
  }
  return out + text.slice(at);
}

function editsOf(edit: WorkspaceEdit, path: string): TextEdit[] {
  const file = edit.files.find((f) => f.kind === "edit" && f.path === path);
  if (!file || file.kind !== "edit") throw new Error(`no edit for ${path}`);
  return file.edits;
}

function prepared(): WorkspaceEdit {
  const call = prepareWorkspaceEdit.mock.calls[0];
  if (!call) throw new Error("prepareWorkspaceEdit was not called");
  return call[0];
}

beforeEach(() => {
  vi.resetAllMocks();
  lspReferences.mockResolvedValue(refs([]));
  prepareWorkspaceEdit.mockImplementation(async (edit) => edit);
  applyWorkspaceEdit.mockResolvedValue(null);
  readManyFileLines.mockResolvedValue(new Map());
});

const SIMPLE = "class C:\n    def value(self):\n        return 1\n";
const SIMPLE_MARKED = "class C:\n    def value(self):\n        return ¦1\n";

describe("availability", () => {
  it.each([
    SIMPLE_MARKED,
    "class C:\n    def ¦value(self):\n        return 1\n",
    "class C:\n    ¦def value(self):\n        return 1\n",
    "class C:\n  ¦  def value(self):\n        return 1\n",
    "class C:\n    def value(self):\n        if self.x:\n            return ¦1\n",
    "class C:\n    def value(self):\n        return ¦None\n",
    "class C:\n    def value(self):\n        yield ¦1\n",
    "class C:\n    def value(self):\n        yield¦\n",
    "class C:\n    def value(self):\n        yield from ¦items\n",
    "class C:\n    async def value(self):\n        return ¦1\n",
    'class C:\n    def value(self: "C"):\n        return ¦1\n',
    "class C:\n    def value(self,):\n        return ¦1\n",
    "class C:\n    def value(cls):\n        return ¦1\n",
    "class C:\n    def value(self): return ¦1\n",
    "class Outer:\n    class Inner:\n        def value(self):\n            return ¦1\n",
  ])("offers the action on %j", (marked) => {
    expect(offered(marked)).toBe(true);
  });

  it.each([
    ["a bare return", "class C:\n    def value(self):\n        return¦\n"],
    ["a bare return with a comment", "class C:\n    def value(self):\n        return  # none¦\n"],
    ["no return", "class C:\n    def value(self):\n        pass¦\n"],
    [
      "a return only in a nested function",
      "class C:\n    def value(self):\n        def inner():\n            return 1\n        ¦pass\n",
    ],
    [
      "a return only in a nested class",
      "class C:\n    def value(self):\n        class D:\n" +
        "            def inner(self):\n                return 1\n        ¦pass\n",
    ],
    ["no parameters", "class C:\n    def value():\n        return ¦1\n"],
    ["two parameters", "class C:\n    def value(self, x):\n        return ¦1\n"],
    ["a default value", "class C:\n    def value(self, x=1):\n        return ¦1\n"],
    ["a keyword-only parameter", "class C:\n    def value(self, *, x):\n        return ¦1\n"],
    ["star arguments", "class C:\n    def value(*args):\n        return ¦1\n"],
    ["a positional-only slash", "class C:\n    def value(self, /):\n        return ¦1\n"],
    ["another receiver name", "class C:\n    def value(this):\n        return ¦1\n"],
    ["a property decorator", "class C:\n    @property\n    def value(self):\n        return ¦1\n"],
    ["a staticmethod decorator", "class C:\n    @staticmethod\n    def value(self):\n        return ¦1\n"],
    ["a dunder name", "class C:\n    def __init__(self):\n        return ¦1\n"],
    [
      "another method of the same name",
      "class C:\n    def value(self):\n        return 1\n    def value(self):\n        return ¦2\n",
    ],
    ["a field of the same name", "class C:\n    value = 1\n    def value(self):\n        return ¦1\n"],
    ["an annotated field", "class C:\n    value: int\n    def value(self):\n        return ¦1\n"],
    ["an updated field", "class C:\n    value += 1\n    def value(self):\n        return ¦1\n"],
    [
      "a nested class of the same name",
      "class C:\n    class value:\n        pass\n    def value(self):\n        return ¦1\n",
    ],
    [
      "a decorated method of the same name",
      "class C:\n    @dec\n    def value(self): pass\n    def value(self):\n        return ¦1\n",
    ],
    ["a syntax error in the method", "class C:\n    def value(self):\n        return ¦1 +\n"],
    ["a syntax error in the class", "class C:\n    def value(self):\n        return ¦1\n    x =\n"],
    ["a top-level function", "def value(self):\n    return ¦1\n"],
    [
      "a function nested in a method",
      "class C:\n    def outer(self):\n        def value(self):\n            return ¦1\n",
    ],
    ["a function in an if in a class", "class C:\n    if flag:\n        def value(self):\n            return ¦1\n"],
    ["the class header", "class C:¦\n    def value(self):\n        return 1\n"],
    ["a decorator line", "class C:\n    @dec¦\n    def value(self):\n        return 1\n"],
  ])("is not offered on %s", (_name, marked) => {
    expect(offered(marked)).toBe(false);
  });

  it("needs an editable Python file and an empty selection", () => {
    expect(offered(SIMPLE_MARKED, { readOnly: true })).toBe(false);
    expect(offered(SIMPLE_MARKED, { stateReadOnly: true })).toBe(false);
    expect(offered(SIMPLE_MARKED, { uiMode: "Ruby" })).toBe(false);
    expect(offered("class C:\n    def value(self):\n        return ¦1¦\n")).toBe(false);
  });

  it("is labelled like PyCharm and registered with the Python intentions", () => {
    const view = mount(SIMPLE_MARKED);
    const action = actionOf(view)!;
    expect(action.id).toBe("python.methodToProperty");
    expect(action.label).toBe(LABEL);
    expect(action.icon).toBe("bulb");
    const intentions = languageSemantics("python")!.intentions!(view);
    expect(intentions.map((intention) => intention.id)).toContain("python.methodToProperty");
  });
});

describe("plan caching", () => {
  it("reuses the method plan across intention lookups in the same snapshot", () => {
    const view = mount(SIMPLE_MARKED);
    const toJSON = vi.spyOn(Text.prototype, "toJSON");
    expect(actionOf(view)).toBeDefined();
    expect(actionOf(view)).toBeDefined();
    expect(toJSON).toHaveBeenCalledTimes(1);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "# edited\n" } });
    expect(actionOf(view)).toBeDefined();
    expect(toJSON).toHaveBeenCalledTimes(2);
  });

  it("computes a separate plan for another method of the same class", () => {
    const text = "class C:\n    def first(self):\n        return 1\n    def second(self):\n        return 2\n";
    const view = mount("class C:\n    def first(self):\n        return ¦1\n    def second(self):\n        return 2\n");
    const toJSON = vi.spyOn(Text.prototype, "toJSON");
    const lineAt = vi.spyOn(Text.prototype, "lineAt");
    expect(actionOf(view)).toBeDefined();
    expect(toJSON).toHaveBeenCalledTimes(1);
    expect(lineAt).toHaveBeenCalledWith(text.indexOf("def first"));
    toJSON.mockClear();
    lineAt.mockClear();
    view.dispatch({ selection: { anchor: text.indexOf("return 2") + 7 } });
    expect(actionOf(view)).toBeDefined();
    expect(toJSON).not.toHaveBeenCalled();
    expect(lineAt).toHaveBeenCalledWith(text.indexOf("def second"));
  });

  it("keeps a method without a return not offered on repeated lookups", () => {
    const view = mount("class C:\n    def value(self):\n        pass¦\n");
    const sliceString = vi.spyOn(Object.getPrototypeOf(view.state.doc) as Text, "sliceString");
    expect(actionOf(view)).toBeUndefined();
    expect(sliceString).toHaveBeenCalled();
    sliceString.mockClear();
    expect(actionOf(view)).toBeUndefined();
    expect(sliceString).not.toHaveBeenCalled();
  });

  it("remembers a cached refusal from the member check", () => {
    const view = mount("class C:\n    def value(self):\n        return 1\n    def value(self):\n        return ¦2\n");
    const toJSON = vi.spyOn(Text.prototype, "toJSON");
    expect(actionOf(view)).toBeUndefined();
    expect(toJSON).toHaveBeenCalledTimes(1);
    expect(actionOf(view)).toBeUndefined();
    expect(toJSON).toHaveBeenCalledTimes(1);
    view.dispatch({ changes: { from: 0, insert: "# edited\n" } });
    expect(actionOf(view)).toBeUndefined();
    expect(toJSON).toHaveBeenCalledTimes(2);
  });
});

describe("rewriting calls", () => {
  it("adds @property and removes empty parentheses from every call", async () => {
    const src =
      "class C:\n" +
      "    def value(self):\n" +
      "        return self.x\n" +
      "\n" +
      "c = C()\n" +
      "print(c.value())\n" +
      "print(C().value( ))\n" +
      "print(c.value()())\n" +
      "print(c.value().other())\n";
    const view = mount(
      "class C:\n" +
        "    def value(self):\n" +
        "        return self.¦x\n" +
        "\n" +
        "c = C()\n" +
        "print(c.value())\n" +
        "print(C().value( ))\n" +
        "print(c.value()())\n" +
        "print(c.value().other())\n",
    );
    const definition = usageIn(OWN, src, 1);
    const first = usageIn(OWN, src, 5);
    const usages = [definition, first, usageIn(OWN, src, 6), usageIn(OWN, src, 7), usageIn(OWN, src, 8), first];
    const preparedEdit: WorkspaceEdit = { files: [] };
    prepareWorkspaceEdit.mockResolvedValueOnce(preparedEdit);
    await runOn(view, usages);

    expect(lspReferences).toHaveBeenCalledWith(
      expect.any(Number),
      3,
      { line: 1, col: 8 },
      false,
      true,
      false,
      false,
      expect.anything(),
    );
    expect(readManyFileLines).not.toHaveBeenCalled();
    expect(prepareWorkspaceEdit).toHaveBeenCalledTimes(1);
    expect(applyWorkspaceEdit).toHaveBeenCalledWith(preparedEdit);
    const generated = prepared();
    expect(generated.files.flatMap((file) => (file.kind === "edit" ? [file.path] : []))).toEqual([OWN]);
    expect(applyFileEdits(src, editsOf(generated, OWN))).toBe(
      "class C:\n" +
        "    @property\n" +
        "    def value(self):\n" +
        "        return self.x\n" +
        "\n" +
        "c = C()\n" +
        "print(c.value)\n" +
        "print(C().value)\n" +
        "print(c.value())\n" +
        "print(c.value.other())\n",
    );
    expect(showHint).not.toHaveBeenCalled();
  });

  it("adds @property when the method has no usages", async () => {
    const view = mount(SIMPLE_MARKED);
    await runOn(view, []);
    const generated = prepared();
    expect(generated).toEqual({
      files: [
        {
          kind: "edit",
          path: OWN,
          edits: [{ range: { start: { line: 1, col: 0 }, end: { line: 1, col: 0 } }, new_text: "    @property\n" }],
        },
      ],
    });
    expect(applyWorkspaceEdit).toHaveBeenCalledWith(generated);
  });

  it("rewrites self.value() calls in another method", async () => {
    const src = "class C:\n    def value(self):\n        return 1\n    def get(self):\n        return self.value()\n";
    const view = mount(
      "class C:\n    def value(self):\n        return ¦1\n    def get(self):\n        return self.value()\n",
    );
    await runOn(view, [usageIn(OWN, src, 4)]);
    const generated = prepared();
    expect(applyFileEdits(src, editsOf(generated, OWN))).toBe(
      "class C:\n    @property\n    def value(self):\n        return 1\n" +
        "    def get(self):\n        return self.value\n",
    );
    expect(showHint).not.toHaveBeenCalled();
  });

  it("keeps CRLF line endings when adding the decorator", async () => {
    const src = "class C:\r\n    def value(self):\r\n        return self.x\r\n\r\nc = C()\r\nprint(c.value())\r\n";
    const view = mount(
      "class C:\r\n    def value(self):\r\n        return self.¦x\r\n\r\nc = C()\r\nprint(c.value())\r\n",
      { crlf: true },
    );
    await runOn(view, [usageIn(OWN, src, 5)]);
    const generated = prepared();
    expect(applyFileEdits(src, editsOf(generated, OWN))).toBe(
      "class C:\r\n    @property\r\n    def value(self):\r\n        return self.x\r\n\r\nc = C()\r\nprint(c.value)\r\n",
    );
  });

  it("rewrites usages in other Python files and reads only those files", async () => {
    const own = "class C:\n    def value(self):\n        return self.x\n\nc = C()\nprint(c.value())\n";
    const b = "from a import C\nprint(C().value())\nprint(C().value( ))\n";
    const z = "from a import C\nc = C()\nprint(c.value( ))\n";
    const view = mount("class C:\n    def value(self):\n        return self.¦x\n\nc = C()\nprint(c.value())\n");
    await runOn(
      view,
      [usageIn(OWN, own, 5), usageIn(B, b, 1), usageIn(B, b, 2), usageIn(Z, z, 2)],
      new Map([
        [B, b.split("\n")],
        [Z, z.split("\n")],
      ]),
    );
    expect(readManyFileLines).toHaveBeenCalledWith([B, Z]);
    const generated = prepared();
    expect(generated.files.flatMap((file) => (file.kind === "edit" ? [file.path] : []))).toEqual([OWN, B, Z]);
    expect(applyFileEdits(own, editsOf(generated, OWN))).toBe(
      "class C:\n    @property\n    def value(self):\n        return self.x\n\nc = C()\nprint(c.value)\n",
    );
    expect(applyFileEdits(b, editsOf(generated, B))).toBe("from a import C\nprint(C().value)\nprint(C().value)\n");
    expect(applyFileEdits(z, editsOf(generated, Z))).toBe("from a import C\nc = C()\nprint(c.value)\n");
    expect(showHint).not.toHaveBeenCalled();
  });

  it("recomputes the method and its position when it runs after edits", async () => {
    const view = mount(SIMPLE_MARKED);
    const action = actionOf(view)!;
    const current = "# head\n" + SIMPLE;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: current },
      selection: { anchor: current.indexOf("return") + 7 },
    });
    lspReferences.mockResolvedValue(refs([]));
    await action.run();
    expect(lspReferences).toHaveBeenCalledWith(
      expect.any(Number),
      3,
      { line: 2, col: 8 },
      false,
      true,
      false,
      false,
      expect.anything(),
    );
    const generated = prepared();
    expect(applyFileEdits(current, editsOf(generated, OWN))).toBe(
      "# head\nclass C:\n    @property\n    def value(self):\n        return 1\n",
    );
  });

  it("does nothing when the method is gone by the time it runs", async () => {
    const view = mount(SIMPLE_MARKED);
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x = 1\n" }, selection: { anchor: 0 } });
    await action.run();
    expect(lspReferences).not.toHaveBeenCalled();
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
    expect(showHint).not.toHaveBeenCalled();
  });

  it("applies no edits when one usage among several is not a call", async () => {
    const own = "class C:\n    def value(self):\n        return 1\nprint(obj.value())\nprint(obj.value(1))\n";
    const view = mount("class C:\n    def value(self):\n        return ¦1\nprint(obj.value())\nprint(obj.value(1))\n");
    const bad = usageIn(OWN, own, 4);
    await runOn(view, [usageIn(OWN, own, 3), bad]);
    expect(showHint).toHaveBeenCalledTimes(1);
    expect(showHint.mock.lastCall![1]).toBe(notCallHint(bad));
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
  });
});

describe("refusals", () => {
  it("refuses when usages cannot be searched", async () => {
    const view = mount(SIMPLE_MARKED);
    const action = actionOf(view)!;
    lspReferences.mockRejectedValueOnce(new Error("no server"));
    await action.run();
    lspReferences.mockResolvedValueOnce(refs([], "indexing"));
    await action.run();
    expect(showHint).toHaveBeenCalledTimes(2);
    for (const call of showHint.mock.calls) {
      expect(call[1]).toBe("Cannot convert 'value' to a property: its usages could not be searched");
      expect(call[2]).toEqual({ tone: "warning" });
    }
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
  });

  it.each([
    ["a bare name", "print(value())"],
    ["an attribute read", "x = obj.value"],
    ["an assignment target", "obj.value = 1"],
    ["a call with an argument", "print(obj.value(1))"],
    ["a keyword argument", "print(obj.value(x=1))"],
    ["a starred argument", "print(obj.value(*args))"],
    ["a comment in the parentheses", "print(obj.value( # why\n))"],
    ["a parenthesized callee", "print((obj.value)())"],
  ])("refuses %s", async (_name, usageLine) => {
    const marked = `class C:\n    def value(self):\n        return ¦1\n${usageLine}\n`;
    const src = marked.replace("¦", "");
    const view = mount(marked);
    const loc = usageIn(OWN, src, 3);
    await runOn(view, [loc]);
    expect(showHint).toHaveBeenCalledTimes(1);
    expect(showHint.mock.lastCall![1]).toBe(notCallHint(loc));
    expect(showHint.mock.lastCall![2]).toEqual({ tone: "warning" });
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
  });

  it("refuses when another file defines the name instead of calling it", async () => {
    const other = "from a import C\nclass D(C):\n    def value(self):\n        return 2\n";
    const view = mount(SIMPLE_MARKED);
    const loc = usageIn(B, other, 2);
    await runOn(view, [loc], new Map([[B, other.split("\n")]]));
    expect(readManyFileLines).toHaveBeenCalledWith([B]);
    expect(showHint.mock.lastCall![1]).toBe(notCallHint(loc));
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
  });

  it("refuses a usage in a file that is not Python", async () => {
    const view = mount(SIMPLE_MARKED);
    const loc: Location = { path: "/p/note.txt", range: { start: pos(0, 0), end: pos(0, 5) } };
    await runOn(view, [loc]);
    expect(showHint.mock.lastCall![1]).toBe(
      "Cannot convert 'value' to a property: usage at /p/note.txt:1:1 is not in a Python file",
    );
    expect(showHint.mock.lastCall![2]).toEqual({ tone: "warning" });
    expect(readManyFileLines).not.toHaveBeenCalled();
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", "resolved"],
    ["failed", "rejected"],
  ])("refuses when a usage file is %s", async (_name, mode) => {
    const view = mount(SIMPLE_MARKED);
    const loc: Location = { path: B, range: { start: pos(0, 0), end: pos(0, 5) } };
    lspReferences.mockResolvedValue(refs([loc]));
    if (mode === "resolved") readManyFileLines.mockResolvedValue(new Map<string, string[] | null>([[B, null]]));
    else readManyFileLines.mockRejectedValue(new Error("io"));
    await actionOf(view)!.run();
    expect(showHint.mock.lastCall![1]).toBe(
      "Cannot convert 'value' to a property: usage at /p/b.py:1:1 could not be read",
    );
    expect(showHint.mock.lastCall![2]).toEqual({ tone: "warning" });
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
  });

  it("reports when preparing the edit fails", async () => {
    const view = mount(SIMPLE_MARKED);
    lspReferences.mockResolvedValue(refs([]));
    prepareWorkspaceEdit.mockRejectedValueOnce(new Error("conflict"));
    await actionOf(view)!.run();
    expect(showHint).toHaveBeenCalledTimes(1);
    expect(showHint.mock.lastCall![1]).toBe("Cannot convert 'value' to a property: the edit could not be applied");
    expect(showHint.mock.lastCall![2]).toEqual({ tone: "warning" });
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
  });

  it("reports when applying the edit fails", async () => {
    const view = mount(SIMPLE_MARKED);
    lspReferences.mockResolvedValue(refs([]));
    applyWorkspaceEdit.mockRejectedValueOnce(new Error("disk"));
    await actionOf(view)!.run();
    expect(prepareWorkspaceEdit).toHaveBeenCalledTimes(1);
    expect(showHint).toHaveBeenCalledTimes(1);
    expect(showHint.mock.lastCall![1]).toBe("Cannot convert 'value' to a property: the edit could not be applied");
  });
});

describe("document changes", () => {
  it("stops quietly when the document changes while usages are searched", async () => {
    const view = mount(SIMPLE_MARKED);
    lspReferences.mockImplementationOnce(async () => {
      view.dispatch({ changes: { from: 0, insert: "# changed\n" } });
      return refs([]);
    });
    await actionOf(view)!.run();
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
    expect(showHint).not.toHaveBeenCalled();
    expect(view.state.sliceDoc()).toBe("# changed\n" + SIMPLE);
  });

  it("stops quietly when the document changes while other files are read", async () => {
    const other = "print(obj.value())\n";
    const loc = usageIn(B, other, 0);
    const view = mount(SIMPLE_MARKED);
    lspReferences.mockResolvedValue(refs([loc]));
    readManyFileLines.mockImplementationOnce(async () => {
      view.dispatch({ changes: { from: 0, insert: "# changed\n" } });
      return new Map([[B, other.split("\n")]]);
    });
    await actionOf(view)!.run();
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
    expect(showHint).not.toHaveBeenCalled();
  });

  it("stops quietly when the document changes before the prepared edit is applied", async () => {
    const view = mount(SIMPLE_MARKED);
    lspReferences.mockResolvedValue(refs([]));
    prepareWorkspaceEdit.mockImplementationOnce(async (edit) => {
      view.dispatch({ changes: { from: 0, insert: "# changed\n" } });
      return edit;
    });
    await actionOf(view)!.run();
    expect(prepareWorkspaceEdit).toHaveBeenCalledTimes(1);
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
    expect(showHint).not.toHaveBeenCalled();
  });
});
