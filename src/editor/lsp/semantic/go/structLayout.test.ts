import "./index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { commands, type Location } from "@/platform/ipc";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../index";
import { structLayoutFix } from "./structLayout";

const readManyFileLines = vi.fn<(paths: readonly string[]) => Promise<Map<string, string[] | null>>>();
const showHint = vi.fn();
const executeAction = vi.fn(async (..._args: unknown[]) => {});
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("../../files", () => ({
  readManyFileLines: (paths: readonly string[]) => readManyFileLines(paths),
  withDocument: (path: string, fn: (doc: number) => unknown) => fn(path === "/p/a.go" ? 1 : 2),
}));
vi.mock("../../lsp", async (orig) => ({
  ...(await orig<typeof import("../../lsp")>()),
  lspRequest: async (run: () => Promise<{ status: string; data: unknown }>) => (await run()).data,
}));
vi.mock("../../hint", () => ({ showHint: (...args: unknown[]) => showHint(...args) }));
vi.mock("@/platform/actions", async (orig) => ({
  ...(await orig<typeof import("@/platform/actions")>()),
  executeAction: (...args: unknown[]) => executeAction(...args),
}));

const support = await loadSupport(findLanguageDescription("Go", "demo.go")!);

/** A state for `source`, its caret at `|`. */
function stateOf(source: string, extensions: readonly unknown[] = []) {
  const state = EditorState.create({
    doc: source.replace("|", ""),
    selection: { anchor: source.indexOf("|") },
    extensions: [support!, ...(extensions as [])],
  });
  return completedSyntaxState(state);
}

function fixOf(source: string) {
  const state = stateOf(source);
  const fix = structLayoutFix(state, state.selection.main.head);
  return fix && { ...fix, text: state.update({ changes: fix.changes }).state.doc.toString() };
}

const struct = (fields: readonly string[], rest = "") =>
  `package a\n\ntype T| struct {\n${fields.map((f) => (f ? `\t${f}\n` : "\n")).join("")}}\n${rest}`;

/** `before → after` of a struct with `fields`, or null when the action isn't offered. */
function sizes(fields: readonly string[], rest?: string): string | null {
  const fix = fixOf(struct(fields, rest));
  return fix && `${fix.before} → ${fix.after}`;
}

/** The lines of the struct with its fields in the better order. */
function reordered(fields: readonly string[]): string[] {
  const text = fixOf(struct(fields))!.text;
  return text
    .slice(text.indexOf("{\n") + 2, text.lastIndexOf("\n}"))
    .split("\n")
    .map((l) => l.trim());
}

describe("Go struct layout", () => {
  it("orders fields from the largest alignment, keeping equal ones in order", () => {
    expect(sizes(["A byte", "B int32", "C byte"])).toBe("12 → 8");
    expect(reordered(["A byte", "B int32", "C byte"])).toEqual(["B int32", "A byte", "C byte"]);
    expect(reordered(["A bool", "B string", "C int16", "D *T", "E uint16", "F bool"])).toEqual([
      "B string",
      "D *T",
      "C int16",
      "E uint16",
      "A bool",
      "F bool",
    ]);
  });

  it("is offered only when bytes are saved", () => {
    expect(sizes(["A int64", "B byte"])).toBeNull();
    // Another order would only move the padding to the end.
    expect(sizes(["A byte", "B int64"])).toBeNull();
    expect(sizes([])).toBeNull();
  });

  it("knows the sizes of Go's types", () => {
    // Between two bytes, a type of alignment 8 and size n takes 8 + n + 8 bytes, and 16 less 8 without the gaps.
    const between = (type: string, rest?: string) => sizes(["A byte", `B ${type}`, "C byte"], rest);
    for (const type of ["int", "uintptr", "float64", "map[string]int", "chan int", "func(a int) (int, error)", "*T"])
      expect(between(type), type).toBe("24 → 16");
    for (const type of ["string", "error", "any", "interface{ M() }", "complex128", "[2]int64", "[0x2]*T"])
      expect(between(type), type).toBe("32 → 24");
    expect(between("[]byte")).toBe("40 → 32");
    expect(between("complex64")).toBe("16 → 12");
    expect(between("(int32)")).toBe("12 → 8");
    expect(between("struct{ a int32; b bool }")).toBe("16 → 12");
  });

  it("follows the types declared in the file", () => {
    expect(sizes(["A byte", "Kind", "C byte"], "type Kind int32\n")).toBe("12 → 8");
    expect(sizes(["A byte", "*pkg.Kind", "C byte"])).toBe("24 → 16");
    expect(sizes(["A byte", "K Kind", "C byte"], "type Kind = Other\ntype Other struct{ a, b int32 }\n")).toBe(
      "16 → 12",
    );
    // A declaration of the file hides the predeclared type.
    expect(sizes(["A byte", "K int64", "C byte"], "type int64 byte\n")).toBeNull();
    // `Kind` of the struct is another type, declared in another file.
    expect(sizes(["A byte", "K Kind", "C byte"], "func f() { type Kind int32 }\n")).toBeNull();
  });

  it("knows common standard library types by their import", () => {
    const withImport = (spec: string, type: string) =>
      fixOf(`package a\n\nimport ${spec}\n\ntype T| struct {\n\tA bool\n\tB ${type}\n\tC bool\n}\n`)?.after;
    expect(withImport('"sync"', "sync.Mutex")).toBe(12);
    expect(withImport('"sync/atomic"', "atomic.Pointer[T]")).toBe(16);
    expect(withImport('clock "time"', "clock.Time")).toBe(32);
    expect(withImport('"example.com/time"', "time.Time")).toBeUndefined();
  });

  it("is not offered when a size isn't known", () => {
    for (const type of ["Other", "pkg.Other", "[n]int64", "[010]int64", "List[int]", "T"])
      expect(sizes(["A byte", `B ${type}`, "C byte", "D int32", "E byte"]), type).toBeNull();
    const generic = "package a\n\ntype T|[P any, int64 any] struct {\n\tA byte\n\tB int64\n\tC byte\n}\n";
    expect(fixOf(generic)).toBeNull();
    expect(fixOf(generic.replace("B int64", "B []P"))?.after).toBe(32);
  });

  it("puts an empty field first, since Go pads one at the end", () => {
    expect(sizes(["A int64", "B struct{}"])).toBe("16 → 8");
    expect(reordered(["A int64", "B struct{}"])).toEqual(["B struct{}", "A int64"]);
  });

  it("leaves structs with a blank field alone", () => {
    expect(sizes(["A byte", "_ [3]byte", "B int64", "C byte"])).toBeNull();
  });

  it("moves comments and tags with their field and keeps blank lines and separate comments", () => {
    expect(
      reordered([
        "// A comes first.",
        "// Really.",
        'A byte `json:"a"` // a',
        "",
        "// Section.",
        "",
        "/* B",
        "",
        "is wide */",
        "B int32",
        "C, D bool /* c */",
        "// End.",
      ]),
    ).toEqual([
      "/* B",
      "",
      "is wide */",
      "B int32",
      "",
      "// Section.",
      "",
      "// A comes first.",
      "// Really.",
      'A byte `json:"a"` // a',
      "C, D bool /* c */",
      "// End.",
    ]);
  });

  it("moves a field of several lines whole", () => {
    expect(reordered(["A byte", "B struct {", "X int32", "}", "C byte"])).toEqual([
      "B struct {",
      "X int32",
      "}",
      "A byte",
      "C byte",
    ]);
  });

  it("is not offered when fields share a line or the struct is unfinished", () => {
    expect(sizes(["A byte; B int32", "C byte"])).toBeNull();
    expect(sizes(["A byte /* one", "two */", "B int32", "C byte"])).toBeNull();
    expect(fixOf("package a\n\ntype T| struct { A byte; B int32; C byte }\n")).toBeNull();
    expect(fixOf("package a\n\ntype T| struct {\n\tA byte\n\tB int32\n\tC byte\n")).toBeNull();
    expect(sizes(["A byte", "B int32 +", "C byte"])).toBeNull();
  });

  it("is offered on the declaration's first line, in a group too", () => {
    const body = "struct {\n\tA byte\n\tB int32\n\tC byte\n}";
    for (const head of ["|type T ", "type T |", "ty|pe T "])
      expect(fixOf(`package a\n\n${head}${body}\n`)).not.toBeNull();
    expect(fixOf(`package a\n\ntype T ${body.replace("{", "{|")}\n`)).not.toBeNull();
    expect(fixOf(`package a\n\ntype T ${body.replace("A", "|A")}\n`)).toBeNull();
    expect(fixOf(`package a\n\ntype (\n\tK int\n\tT| ${body}\n\tU ${body}\n)\n`)?.name).toBe("T");
    expect(fixOf(`package a\n\ntype (\n\tK| int\n\tT ${body}\n)\n`)).toBeNull();
  });
});

describe("Update struct layout", () => {
  const PATH = "/p/a.go";
  const SOURCE = struct(["A byte", "B int32", "C byte"]);
  const DONE = struct(["B int32", "A byte", "C byte"]).replace("|", "");
  let files: Record<string, string>;
  let view: EditorView;

  /** The places of `name` as a word in the files, its declaration left out. */
  const usagesOf = (name: string): Location[] =>
    Object.entries(files).flatMap(([path, text]) =>
      text.split("\n").flatMap((line, row) =>
        [...line.matchAll(new RegExp(`\\b${name}\\b`, "g"))]
          .filter(() => !line.startsWith(`type ${name} `))
          .map((m) => ({
            path,
            range: { start: { line: row, col: m.index }, end: { line: row, col: m.index + name.length } },
          })),
      ),
    );

  const intentions = () => languageSemantics("go")!.intentions!(view);

  async function run(other: string) {
    files = { [PATH]: SOURCE.replace("|", ""), "/p/b.go": `package a\n\n${other}\n` };
    view = new EditorView({
      state: stateOf(SOURCE, [
        history(),
        lspDoc.of({ doc: 1, path: PATH, language: "go", uiMode: "Go", readOnly: false }),
      ]),
    });
    const [intention] = intentions();
    expect(intention!.label).toBe("Update struct 'T' layout (12 → 8 bytes)");
    await intention!.run();
    return view.state.doc.toString();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    readManyFileLines.mockImplementation(async (paths) => new Map(paths.map((p) => [p, files[p]!.split("\n")])));
    vi.spyOn(commands, "lspReferences").mockImplementation(async (_request, doc, pos) => {
      const line = files[doc === 1 ? PATH : "/p/b.go"]!.split("\n")[pos.line]!;
      const name = /^\w+/.exec(line.slice(pos.col))![0];
      return { status: "ok", data: { locations: usagesOf(name), incomplete: null } };
    });
  });
  afterEach(() => {
    view.destroy();
    vi.restoreAllMocks();
  });

  it("reorders the fields as one undo step when every literal names them", async () => {
    const other = [
      "var a = T{A: 1, C: 2}",
      "var b = []*T{{A: 1}, {}}",
      "var c = map[string]T{x: {B: 1}}",
      "var d = [][]T{{a, a}}",
      "var e = map[T]int{{A: 1}: 2}",
      "var f = Box[T]{1}",
      "func g(t T) []int { return []int{1, len(T{}.X)} }",
      "type U struct{ T; n int }",
      "type L []T",
      "var h = L{{A: 1}, a}",
      "type M map[string]T",
      'var i = M{"k": {A: 1}, "l": a}',
    ];
    expect(await run(other.join("\n"))).toBe(DONE);
    expect(showHint).not.toHaveBeenCalled();
    expect(intentions()).toEqual([]);
    undo(view);
    expect(view.state.doc.toString()).toBe(SOURCE.replace("|", ""));
  });

  it.each([
    ["a literal", "var a = T{1, 2, 3}"],
    ["a pointer to one", "var a = &T{1, 2, 3}"],
    ["a slice", "var a = []T{{A: 1}, {1, 2, 3}}"],
    ["a slice of pointers", "var a = []*T{{1, 2, 3}}"],
    ["a nested array", "var a = [][2]T{{{1, 2, 3}}}"],
    ["map values", 'var a = map[string]T{"k": {1, 2, 3}}'],
    ["map keys", "var a = map[T]bool{{1, 2, 3}: true}"],
    ["a type argument", "var a = List[T]{{1, 2, 3}}"],
    ["a literal in another one", "var a = []any{T{1, 2, 3}}"],
    ["a type made of it", "type U T\nvar a = U{1, 2, 3}"],
    ["a map type made of it", 'type U map[string]T\nvar a = U{"k": {1, 2, 3}}'],
    ["a map type with it as the key", "type U map[T]bool\nvar a = U{{1, 2, 3}: true}"],
    ["a map type with it as key and value", "type U map[T]T\nvar a = U{{A: 1}: {1, 2, 3}}"],
    ["slices of a type made of it", "type U []T\nvar a = []U{{{1, 2, 3}}}"],
    ["a key of a type argument", "var a = Set[T]{{1, 2, 3}: true}"],
    ["a type made of a slice of it", "type U []T\n\ntype V = U\nvar a = V{{1, 2, 3}}"],
  ])("refuses when values are listed without names in %s", async (_, other) => {
    expect(await run(other)).toBe(SOURCE.replace("|", ""));
    expect(showHint.mock.lastCall![1]).toBe("Cannot reorder the fields of 'T': it is created without field names");
    expect(executeAction).toHaveBeenCalledWith("find.showUsageResults", {
      symbol: "T",
      locations: [expect.objectContaining({ path: "/p/b.go" })],
    });
  });

  it("refuses when the usages can't be searched completely", async () => {
    vi.mocked(commands.lspReferences).mockResolvedValueOnce({
      status: "ok",
      data: { locations: [], incomplete: "indexing" },
    });
    expect(await run("")).toBe(SOURCE.replace("|", ""));
    view.destroy();
    vi.mocked(commands.lspReferences).mockRejectedValueOnce(new Error("no server"));
    expect(await run("")).toBe(SOURCE.replace("|", ""));
    view.destroy();
    readManyFileLines.mockImplementationOnce(async (paths) => new Map(paths.map((p) => [p, null])));
    expect(await run("var a = T{}")).toBe(SOURCE.replace("|", ""));
    expect(showHint.mock.calls.map((c) => c[1])).toEqual(
      Array(3).fill("Cannot reorder the fields of 'T': its usages could not be searched"),
    );
  });

  it("refuses when a usage is where the parser lost track", async () => {
    // Valid Go that the editor's grammar can't read.
    const lost =
      "func f(c C) {\n\tfor {\n\t\tswitch c.typ {\n\t\tcase add1:\n\t\t\tg(c)\n\t\t}\n\t}\n}\nvar a = T{1, 2, 3}";
    expect(await run(lost)).toBe(SOURCE.replace("|", ""));
    expect(showHint).toHaveBeenCalledOnce();
  });

  it("changes nothing when the document was edited during the search", async () => {
    vi.mocked(commands.lspReferences).mockImplementationOnce(async () => {
      view.dispatch({ changes: { from: 0, insert: "// x\n" } });
      return { status: "ok", data: { locations: [], incomplete: null } };
    });
    expect(await run("")).toBe("// x\n" + SOURCE.replace("|", ""));
  });

  it("is not offered in a read-only editor, with a selection or outside a file", async () => {
    await run("var a = T{1, 2, 3}");
    expect(intentions()).toHaveLength(1);
    view.dispatch({ selection: { anchor: 0, head: view.state.selection.main.head } });
    expect(intentions()).toEqual([]);
    for (const extensions of [[EditorState.readOnly.of(true)], []]) {
      const other = new EditorView({ state: stateOf(SOURCE, extensions) });
      expect(languageSemantics("go")!.intentions!(other)).toEqual([]);
      other.destroy();
    }
  });
});
