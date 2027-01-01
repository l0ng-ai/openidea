import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import type { ClassInheritance, Location, Pos, References, TextEdit, WorkspaceEdit } from "@/platform/ipc";
import { completedSyntaxState } from "@/test/syntax";

const lspReferences = vi.fn<(...args: unknown[]) => Promise<References>>();
const prepareWorkspaceEdit = vi.fn<(edit: WorkspaceEdit) => Promise<WorkspaceEdit>>(async (edit) => edit);
const applyWorkspaceEdit = vi.fn<(edit: WorkspaceEdit) => Promise<null>>(async () => null);
const readManyFileLines = vi.fn<(paths: readonly string[]) => Promise<Map<string, string[] | null>>>(
  async () => new Map<string, string[] | null>(),
);
const navInheritance = vi.fn<() => Promise<ClassInheritance[]>>(async () => []);
/** Files outside the project by module name. */
const libraries = new Map<string, { path: string; text: string }>();
/** The text of a file the index leaves out. */
let readFile = (_path: string) => "";
const libraryAt = (path: string) => [...libraries.values()].find((file) => file.path === path);
const ok = async <T>(data: T) => ({ status: "ok" as const, data });
const showHint = vi.fn();
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      lspReferences,
      prepareWorkspaceEdit,
      applyWorkspaceEdit,
      navInheritance,
      navResolveModule: async () => null,
      navPythonLibraryModule: (module: string) =>
        module === "broken" ? Promise.reject(new Error("no command")) : ok(libraries.get(module)?.path ?? null),
      navPythonFileClasses: (path: string) => ok(classesIn(path, libraryAt(path)?.text ?? readFile(path))),
    },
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
const { forgetInheritanceGraph } = await import("@/editor/navigation/inheritanceGraph");
const { useTasks } = await import("@/workbench/tasks");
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
  path?: string;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(
  marked: string,
  { readOnly = false, stateReadOnly = false, uiMode = "Python", crlf = false, path = OWN }: MountOptions = {},
) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path, language: "python", uiMode, readOnly };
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
  navInheritance.mockImplementation(async () => classesIn(OWN, view.state.doc.toString()));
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

/** The classes of `text` with their bases, as the backend's index lists them. */
function classesIn(path: string, text: string): ClassInheritance[] {
  return text.split("\n").flatMap((lineText, line) => {
    const found = /^(\s*class )(\w+)(?:\((.*)\))?:/.exec(lineText);
    if (!found) return [];
    const bases = found[3]?.split(",").map((base) => base.trim().split(".").at(-1)!) ?? [];
    return [{ path, line, col: found[1]!.length, name: found[2]!, bases }];
  });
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
  libraries.clear();
  forgetInheritanceGraph();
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

describe("overrides", () => {
  const BASE =
    "class Base:\n    def value(self):\n        return 0\n\n    def show(self):\n        return self.value()\n";
  const IMPORTING = "from b import Base\n\n\nclass C(Base):\n    def value(self):\n        return ¦1\n";

  /** Runs the action in `marked` with `others` in the project; the server finds no usage, as basedpyright. */
  async function convert(marked: string, others: Record<string, string> = {}) {
    const files = new Map(Object.entries({ [OWN]: marked.replace("¦", ""), ...others }));
    readManyFileLines.mockImplementation(
      async (paths) => new Map(paths.map((p) => [p, (files.get(p) ?? libraryAt(p)?.text)?.split("\n") ?? null])),
    );
    const view = mount(marked);
    navInheritance.mockResolvedValue([...files].flatMap(([path, text]) => classesIn(path, text)));
    await actionOf(view)!.run();
  }

  const refused = (reason: string) => {
    expect(showHint).toHaveBeenCalledTimes(1);
    expect(showHint.mock.lastCall!.slice(1)).toEqual([
      `Cannot convert 'value' to a property: ${reason}`,
      { tone: "warning" },
    ]);
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
  };
  const converted = () => {
    expect(showHint).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).toHaveBeenCalledTimes(1);
  };

  it("refuses a method that overrides one in the same file", async () => {
    await convert(`${BASE}\nclass C(Base):\n    def value(self):\n        return ¦1\n`);
    refused("it overrides the declaration at /p/a.py:2:9");
  });

  it("refuses a method that overrides one in another file, any number of classes above", async () => {
    await convert(IMPORTING.replace("import Base", "import Middle as Base"), {
      [B]: `${BASE}\nclass Middle(Base):\n    pass\n`,
    });
    refused("it overrides the declaration at /p/b.py:2:9");
  });

  it("refuses a method that overrides one of an installed package", async () => {
    libraries.set("b", { path: "/lib/b.py", text: BASE });
    await convert(IMPORTING);
    refused("it overrides the declaration at /lib/b.py:2:9");
  });

  it("refuses a method that a class below overrides", async () => {
    await convert(SIMPLE_MARKED, {
      [B]: "from a import C\n\nclass D(C):\n    pass\n\nclass E(D):\n    async def value(self):\n        return 2\n",
    });
    refused("it is overridden at /p/b.py:7:15");
  });

  it.each([
    ["decorated", "    @abstractmethod\n    def value(self):\n        ...\n", "3:9"],
    ["conditional", "    if DEBUG:\n        def value(self):\n            return 0\n", "3:13"],
    ["not quite property", "    @not_a_property_at_all\n    def value(self):\n        return 0\n", "3:9"],
    ["annotated", "    value: Callable[[], int]\n", "2:5"],
    [
      "conditional second",
      "    if TYPE_CHECKING:\n        value: int\n    else:\n        def value(self):\n            return 0\n",
      "5:13",
    ],
    ["static", "    @staticmethod\n    def value():\n        return 0\n", "3:9"],
  ])("refuses to override a %s method", async (_name, method, at) => {
    await convert(`class Base:\n${method}\nclass C(Base):\n    def value(self):\n        return ¦1\n`);
    refused(`it overrides the declaration at /p/a.py:${at}`);
  });

  it.each([
    "property",
    "property  # type: ignore[misc]",
    "cached_property",
    "cached_property()",
    "abc.abstractproperty",
    "functools.cached_property",
  ])("converts a method whose base and override are @%s", async (decorator) => {
    const property = `    @${decorator}\n    def value(self):\n        return 0\n`;
    await convert(
      `class Base:\n${property}\nclass C(Base):\n    def value(self):\n        return ¦1\n\nclass D(C):\n${property}`,
    );
    converted();
  });

  it.each([
    ["other methods", "    def other(self):\n        return 0\n"],
    [
      "a function in a method",
      "    def other(self):\n        def value():\n            return 0\n        return value\n",
    ],
    ["a method of a class inside", "    class Inner:\n        def value(self):\n            return 0\n"],
  ])("converts a method when the base has %s", async (_name, body) => {
    await convert(`class Base:\n${body}\nclass C(Base):\n    def value(self):\n        return ¦1\n`);
    converted();
  });

  it("converts a method that only an unrelated class has too", async () => {
    await convert(SIMPLE_MARKED, { [B]: BASE });
    converted();
  });

  it("converts a private method, which a class above can't call", async () => {
    await convert(
      "class Base:\n    def __value(self):\n        return 0\n\nclass C(Base):\n    def __value(self):\n        return ¦1\n",
    );
    converted();
  });

  it("converts a method of a class whose base is not found", async () => {
    await convert(IMPORTING);
    converted();
  });

  it("refuses when the classes of the project can't be read", async () => {
    const view = mount(SIMPLE_MARKED);
    navInheritance.mockRejectedValue(new Error("no index"));
    await actionOf(view)!.run();
    refused("its usages could not be searched");
  });

  it("reads the classes of a file the index leaves out", async () => {
    const path = "/p/gui.pyw";
    for (const [below, outcome] of [
      ["", converted],
      ["\nclass D(C):\n    def value(self):\n        return 2\n", () => refused(`it is overridden at ${path}:6:9`)],
    ] as const) {
      vi.clearAllMocks();
      const view = mount(SIMPLE_MARKED + below, { path });
      readFile = () => SIMPLE + below;
      navInheritance.mockResolvedValue([]);
      // oxlint-disable-next-line no-await-in-loop -- one run at a time
      await actionOf(view)!.run();
      outcome();
    }
  });

  it.each([
    ["is behind the file", [{ path: OWN, line: 7, col: 6, name: "C", bases: [] }]],
    [
      "puts another class where the one below is",
      [...classesIn(OWN, SIMPLE), { path: B, line: 0, col: 6, name: "D", bases: ["C"] }],
    ],
  ])("refuses when the index %s", async (_name, classes) => {
    const view = mount(SIMPLE_MARKED);
    navInheritance.mockResolvedValue(classes);
    readManyFileLines.mockImplementation(
      async (paths) => new Map(paths.map((p) => [p, ["class X:", "    value = 1", "from a import C"]])),
    );
    await actionOf(view)!.run();
    refused("its usages could not be searched");
  });

  it("refuses when the module of a base can't be looked up", async () => {
    await convert(IMPORTING.replace("from b", "from broken"));
    refused("its usages could not be searched");
  });

  it("refuses when a class below inherits the method from an installed package", async () => {
    libraries.set("b", { path: "/lib/b.py", text: BASE });
    await convert(SIMPLE_MARKED, { [Z]: "from a import C\nfrom b import Base\n\nclass D(C, Base):\n    pass\n" });
    refused("it overrides the declaration at /lib/b.py:2:9");
  });

  it("refuses a method that a class many levels below overrides", async () => {
    const chain = Array.from({ length: 14 }, (_, i) => `class C${i}(C${i ? i - 1 : ""}):\n    pass\n`).join("");
    await convert(`${SIMPLE_MARKED}${chain}class Last(C13):\n    def value(self):\n        return 2\n`);
    refused("it is overridden at /p/a.py:33:9");
  });

  it("reads a file again for its usages after the classes in it", async () => {
    const older = "from a import C\n\nclass D(C):\n    other = C().value()\n";
    const newer = `# edited\n${older}`;
    const view = mount(SIMPLE_MARKED);
    navInheritance.mockResolvedValue([...classesIn(OWN, SIMPLE), ...classesIn(B, older)]);
    let checked = false;
    readManyFileLines.mockImplementation(async (paths) => {
      const text = checked ? newer : older;
      // The imports of B are read before its classes are checked.
      checked = reads++ > 0;
      return new Map(paths.map((p) => [p, text.split("\n")]));
    });
    let reads = 0;
    const usage = usageIn(B, older, 3);
    lspReferences.mockResolvedValue(refs([usage]));
    await actionOf(view)!.run();
    refused(notCallHint(usage).split(": ").slice(1).join(": "));
  });

  it("refuses while the project is being indexed", async () => {
    useTasks.setState({ indexing: { files: 1, symbols: 1 } });
    try {
      await actionOf(mount(SIMPLE_MARKED))!.run();
    } finally {
      useTasks.setState({ indexing: null });
    }
    refused("its usages could not be searched");
  });

  it("refuses when the file of a class below can't be read", async () => {
    const view = mount(SIMPLE_MARKED);
    const below = classesIn(B, "from a import C\n\nclass D(C):\n    pass\n");
    navInheritance.mockResolvedValue([...classesIn(OWN, SIMPLE), ...below]);
    readManyFileLines.mockImplementation(
      async (paths) => new Map(paths.map((p) => [p, p === OWN ? SIMPLE.split("\n") : null])),
    );
    await actionOf(view)!.run();
    refused("its usages could not be searched");
  });

  it("refuses when another base of a class below declares the method", async () => {
    await convert(SIMPLE_MARKED, { [B]: `from a import C\n\n${BASE}\nclass D(C, Base):\n    pass\n` });
    refused("it overrides the declaration at /p/b.py:4:9");
  });

  it("refuses when a class above or below assigns the name", async () => {
    await convert(SIMPLE_MARKED, { [B]: "from a import C\n\nclass D(C):\n    value = fast_value\n" });
    refused("it is overridden at /p/b.py:4:5");
    showHint.mockClear();
    forgetInheritanceGraph();
    await convert("class Base:\n    value = default\n\nclass C(Base):\n    def value(self):\n        return ¦1\n");
    refused("it overrides the declaration at /p/a.py:2:5");
  });

  it.each([
    "value: int",
    "value: int = 0",
    "value = property(read)",
    "def value(self):\n        return 0\n    value = property(value)",
    "@property\n    def value(self):\n        return 0\n    @value.setter\n    def value(self, to):\n        pass",
  ])("converts a method that a base declares as %s", async (declaration) => {
    await convert(`class Base:\n    ${declaration}\n\nclass C(Base):\n    def value(self):\n        return ¦1\n`);
    converted();
  });

  it("refuses a private method that a base of the same name has", async () => {
    await convert("from b import Config as Base\n\nclass _Config(Base):\n    def __value(self):\n        return ¦1\n", {
      [B]: "class Config:\n    def __value(self):\n        return 0\n",
    });
    expect(showHint.mock.lastCall![1]).toBe(
      "Cannot convert '__value' to a property: it overrides the declaration at /p/b.py:2:9",
    );
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
  });

  it("stops quietly when the document changes while the classes are read", async () => {
    const view = mount(SIMPLE_MARKED);
    navInheritance.mockImplementation(async () => {
      view.dispatch({ changes: { from: 0, insert: "# edited\n" } });
      return [];
    });
    await actionOf(view)!.run();
    expect(showHint).not.toHaveBeenCalled();
    expect(prepareWorkspaceEdit).not.toHaveBeenCalled();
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
