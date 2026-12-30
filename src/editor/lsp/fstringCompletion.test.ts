import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState, Text } from "@codemirror/state";
import { NodeType, Tree } from "@lezer/common";
import { EditorView } from "@codemirror/view";
import { acceptCompletion, completionStatus, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { languages } from "@codemirror/language-data";
import type { CompletionItem } from "@/bindings";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { setInvokeRoute } from "@/platform/tauriCore";
import { completedSyntaxState } from "@/test/syntax";
import { clearBackoffs } from "./availability";
import { completionExtension, explicitCompletion } from "./completion";
import {
  buildFStringVirtualRequest,
  buildFStringVirtualRequestFromDoc,
  documentLineStarts,
  documentText,
  pythonFStringOccurrence,
  pythonFStringOccurrenceInState,
} from "./fstringCompletion";
import { lspDoc } from "./lsp";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: (await import("@/test/channel")).TestChannel,
}));

vi.mock("@codemirror/language", async (original) => {
  const actual = await original<typeof import("@codemirror/language")>();
  return {
    ...actual,
    ensureSyntaxTree: vi.fn(actual.ensureSyntaxTree),
    syntaxTree: vi.fn(actual.syntaxTree),
  };
});

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

function item(over: Partial<CompletionItem> = {}): CompletionItem {
  return {
    label: "name",
    labelDetail: null,
    labelDescription: null,
    detail: null,
    kind: "variable",
    documentation: null,
    sortText: null,
    filterText: null,
    preselect: false,
    deprecated: false,
    insertText: "name",
    isSnippet: false,
    replaceRange: null,
    replaceRangeTab: null,
    additionalEdits: [],
    commitCharacters: [],
    command: null,
    data: null,
    server: 1,
    ...over,
  };
}

/** `text` with `|` marking the caret. */
function marked(markedText: string): { text: string; pos: number } {
  const pos = markedText.indexOf("|");
  return { text: markedText.replace("|", ""), pos };
}

/** `markedText` in an editor state whose Python syntax tree is fully parsed. */
function pythonSyntaxState(markedText: string) {
  const { text, pos } = marked(markedText);
  const state = completedSyntaxState(
    EditorState.create({
      doc: text,
      selection: { anchor: pos },
      extensions: [python],
    }),
  );
  return { text, pos, state };
}

/** Runs `fn` while counting `Text.prototype.toString` calls. */
function trackToString<T>(fn: () => T): { value: T; calls: number } {
  const spy = vi.spyOn(Text.prototype, "toString");
  try {
    return { value: fn(), calls: spy.mock.calls.length };
  } finally {
    spy.mockRestore();
  }
}

describe("Python f-string completion detection", () => {
  it("finds a caret after `{` or inside an unclosed expression in a plain string", () => {
    for (const raw of [`s = "hello {|"`, `s = "hello {na|"`, `s = 'hello {na|'`, `s = """hello {na|"""`]) {
      const { text, pos } = marked(raw);
      const found = pythonFStringOccurrence(text, pos);
      expect(found, raw).not.toBeNull();
      expect(found!.fPrefix, raw).toBe("f");
      expect(found!.exprStart, raw).toBe(text.lastIndexOf("{"));
      expect(found!.hasClosingBrace, raw).toBe(false);
      expect(found!.caret, raw).toBe(pos);
    }
  });

  it("handles raw and unicode prefixes and a closing brace already typed", () => {
    const raw = marked(`s = r"hello {na|"`);
    const found = pythonFStringOccurrence(raw.text, raw.pos);
    expect(found).toMatchObject({ prefix: "r", fPrefix: "fr", hasClosingBrace: false });

    const upper = marked(`s = R"hello {na|"`);
    expect(pythonFStringOccurrence(upper.text, upper.pos)).toMatchObject({ prefix: "R", fPrefix: "fR" });

    const unicode = marked(`s = u"hello {na|"`);
    expect(pythonFStringOccurrence(unicode.text, unicode.pos)).toMatchObject({ prefix: "u", fPrefix: "f" });

    const closed = marked(`s = "hello {na|me}"`);
    expect(pythonFStringOccurrence(closed.text, closed.pos)).toMatchObject({
      exprStart: closed.text.indexOf("{"),
      hasClosingBrace: true,
    });
  });

  it("counts odd runs of braces as an expression and even runs as escaped text", () => {
    const escaped = marked(`s = "hello {{|"`);
    expect(pythonFStringOccurrence(escaped.text, escaped.pos)).toBeNull();
    const escapedName = marked(`s = "hello {{name}|"`);
    expect(pythonFStringOccurrence(escapedName.text, escapedName.pos)).toBeNull();
    const odd = marked(`s = "hello {{{na|"`);
    expect(pythonFStringOccurrence(odd.text, odd.pos)?.exprStart).toBe(odd.text.lastIndexOf("{"));
  });

  it("leaves the fields of a str.format call alone", () => {
    for (const raw of [`s = "{na|}".format(name=1)`, `s = ("{na|}") .format_map(m)`]) {
      const { text, pos } = marked(raw);
      expect(pythonFStringOccurrence(text, pos), raw).toBeNull();
    }
  });

  it("needs the open brace and caret on the same line", () => {
    const multiline = marked(`s = """hello\n{na|"""`);
    expect(pythonFStringOccurrence(multiline.text, multiline.pos)).not.toBeNull();
    const crossed = marked(`s = """hello {na\n|"""`);
    expect(pythonFStringOccurrence(crossed.text, crossed.pos)).toBeNull();
  });

  it.each([
    `s = f"hello {na|"`,
    `s = f"hello {|}"`,
    `s = "hello {name}|"`,
    `s = "hello {{|"`,
    `s = b"hello {na|"`,
    `s = rb"hello {na|"`,
    `x = {|`,
    `# "hello {|"`,
  ])("does not trigger at %s", (raw) => {
    const { text, pos } = marked(raw);
    expect(pythonFStringOccurrence(text, pos)).toBeNull();
  });
});

describe("Python f-string occurrence from the syntax tree", () => {
  it("finds the occurrence and virtual request in a plain string on a dict line", () => {
    const { text, pos, state } = pythonSyntaxState(`d = {"a": "val {na|"}`);
    const { value: found, calls } = trackToString(() => pythonFStringOccurrenceInState(state, pos));
    expect(calls).toBe(0);
    const scanned = pythonFStringOccurrence(text, pos);
    expect(found).not.toBeNull();
    expect(found).toEqual(scanned);

    const request = buildFStringVirtualRequestFromDoc(state.doc, found!);
    const expected = buildFStringVirtualRequest(text, scanned!);
    expect(request.text).toBe(expected.text);
    expect(request.pos).toEqual(expected.pos);
    expect(request.info).toEqual(expected.info);
    expect(request.text).toBe(`d = {"a": f"val {na}"}`);
    expect(request.info).toEqual({
      prefixFrom: text.indexOf('"val'),
      prefixTo: text.indexOf('"val'),
      insertPrefix: "f",
      closeAt: text.indexOf('"', text.indexOf("na")),
      textBraces: [],
    });
  });

  it.each([
    ["a raw prefix", `s = r"hello {na|"`, "r", "fr"],
    ["an upper-case raw prefix", `s = R"hello {na|"`, "R", "fR"],
    ["a unicode prefix", `s = u"hello {na|"`, "u", "f"],
    ["a triple-quoted string", `s = """hello {na|"""`, "", "f"],
    ["a triple-quoted raw string", `s = r"""hello {na|"""`, "r", "fr"],
    ["an escaped quote inside the literal", 's = "say \\"hi\\" {na|"', "", "f"],
  ])("matches the document scan for %s", (_name, raw, prefix, fPrefix) => {
    const { text, pos, state } = pythonSyntaxState(raw);
    const { value: found, calls } = trackToString(() => pythonFStringOccurrenceInState(state, pos));
    expect(calls).toBe(0);
    const scanned = pythonFStringOccurrence(text, pos);
    expect(scanned).not.toBeNull();
    expect(found).toEqual(scanned);
    expect(found).toMatchObject({ prefix, fPrefix });

    const request = buildFStringVirtualRequestFromDoc(state.doc, found!);
    const expected = buildFStringVirtualRequest(text, scanned!);
    expect(request.text).toBe(expected.text);
    expect(request.pos).toEqual(expected.pos);
    expect(request.info).toEqual(expected.info);
  });

  it("matches the document scan for an unclosed literal", () => {
    const { text, pos, state } = pythonSyntaxState(`s = "hello {na|`);
    expect(pythonFStringOccurrenceInState(state, pos)).toEqual(pythonFStringOccurrence(text, pos));
  });

  it("keeps the open expression and caret on the same line in triple-quoted strings", () => {
    for (const raw of [`s = """hello\n{na|"""`, `s = """hello {na\n|"""`]) {
      const { text, pos, state } = pythonSyntaxState(raw);
      expect(pythonFStringOccurrenceInState(state, pos)).toEqual(pythonFStringOccurrence(text, pos));
    }
  });

  it.each([
    ["an empty dict literal", `d = {|}`],
    ["a variable in a dict literal", `d = {"a": 1, "b": va|}`],
    ["a comment", `# "hello {na|"`],
    ["an existing f-string", `s = f"hello {na|}"`],
    ["a bytes literal", `s = b"hello {na|"`],
    ["a string without an open brace", `s = "hello|"`],
    ["a dict string without an open brace", `d = {"a": "val|"}`],
    ["a caret after the closing quote", `s = "hello {na"|`],
  ])("returns null from the syntax tree for %s", (_name, raw) => {
    const { text, pos, state } = pythonSyntaxState(raw);
    const { value: found, calls } = trackToString(() => pythonFStringOccurrenceInState(state, pos));
    expect(found).toBeNull();
    expect(found).toEqual(pythonFStringOccurrence(text, pos));
    expect(calls).toBe(0);
  });

  it("falls back to the document scan when the syntax tree is unavailable", () => {
    const { text, pos } = marked(`s = "hello {na|"`);
    const state = EditorState.create({ doc: text, selection: { anchor: pos } });
    const spy = vi.spyOn(Text.prototype, "toString");
    try {
      const found = pythonFStringOccurrenceInState(state, pos);
      expect(found).toEqual(pythonFStringOccurrence(text, pos));
      expect(found).not.toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
      pythonFStringOccurrenceInState(state, pos);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("falls back to the document scan when the parsed tree does not cover the caret", () => {
    const { text, pos } = marked(`s = "hello {na|"`);
    const state = EditorState.create({ doc: text, selection: { anchor: pos }, extensions: [python] });
    vi.mocked(syntaxTree).mockReturnValueOnce(Tree.empty);
    vi.mocked(ensureSyntaxTree).mockReturnValueOnce(Tree.empty);
    const spy = vi.spyOn(Text.prototype, "toString");
    try {
      const found = pythonFStringOccurrenceInState(state, pos);
      expect(found).toEqual(pythonFStringOccurrence(text, pos));
      expect(found).not.toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not copy a large literal when the caret line has no `{` inside it", () => {
    const long = "x".repeat(4000);
    const { text, pos, state } = pythonSyntaxState(`d = {"a": """${long}\n  ta|il\n"""\n}`);
    const line = state.doc.lineAt(pos);
    const spy = vi.spyOn(state.doc, "sliceString");
    try {
      const found = pythonFStringOccurrenceInState(state, pos);
      const lengths = spy.mock.calls.map(([from, to]) => (to === undefined ? Number.POSITIVE_INFINITY : to - from));
      expect(lengths.length).toBeGreaterThan(0);
      expect(Math.max(...lengths)).toBeLessThanOrEqual(line.text.length);
      expect(found).toBeNull();
      expect(found).toEqual(pythonFStringOccurrence(text, pos));
    } finally {
      spy.mockRestore();
    }
  });

  it("ignores a brace on an earlier line of a triple-quoted literal", () => {
    for (const raw of [`s = """{a}\nlong\n...|"""`, `s = """{a\nlong\n...|"""`]) {
      const { text, pos, state } = pythonSyntaxState(raw);
      const found = pythonFStringOccurrenceInState(state, pos);
      expect(found, raw).toBeNull();
      expect(found, raw).toEqual(pythonFStringOccurrence(text, pos));
    }
  });

  it("keeps nested quote and closing-brace scans inside the literal body", () => {
    for (const raw of [`s = "hello {na|" + x}`, `d = {"k": "hello {na|"}`, `s = 'x {f("b", na|'`]) {
      const { text, pos, state } = pythonSyntaxState(raw);
      const found = pythonFStringOccurrenceInState(state, pos);
      expect(found, raw).not.toBeNull();
      expect(found, raw).toEqual(pythonFStringOccurrence(text, pos));
      expect(found!.exprStart, raw).toBe(text.lastIndexOf("{"));
      expect(found!.hasClosingBrace, raw).toBe(false);
    }
  });

  it("falls back to the document scan when a recovered String node disagrees with the scan", () => {
    const { text, pos, state } = pythonSyntaxState(`s = '{"id": {na|, "b": 1}'`);
    const stringType = NodeType.define({ name: "String", id: 71 });
    const recovered = new Tree(stringType, [], [], text.length - 5);
    vi.mocked(syntaxTree).mockReturnValueOnce(new Tree(NodeType.none, [recovered], [4], text.length));
    const found = pythonFStringOccurrenceInState(state, pos);
    expect(found).not.toBeNull();
    expect(found).toEqual(pythonFStringOccurrence(text, pos));
    expect(found!.exprStart).toBe(text.lastIndexOf("{"));
  });

  it("returns null when the brace before the caret is already closed", () => {
    for (const raw of [`s = "hello {a} lo|ng {b"`, `d = {"k": "hello {a} lo|ng {b"}`]) {
      const { text, pos, state } = pythonSyntaxState(raw);
      const found = pythonFStringOccurrenceInState(state, pos);
      expect(found, raw).toBeNull();
      expect(found, raw).toEqual(pythonFStringOccurrence(text, pos));
    }
  });

  it("does not let a `\\N{` escape see a brace after the literal", () => {
    const { text, pos, state } = pythonSyntaxState(`d = {"k": "\\N{x {na|"}`);
    const found = pythonFStringOccurrenceInState(state, pos);
    expect(found).not.toBeNull();
    expect(found).toEqual(pythonFStringOccurrence(text, pos));
    expect(found!.exprStart).toBe(text.lastIndexOf("{"));
    expect(found!.textBraces).toEqual([text.indexOf("\\N{") + 2]);
    expect(found!.hasClosingBrace).toBe(false);
  });

  it("stops closing-brace scans at the literal body", () => {
    const { text, pos, state } = pythonSyntaxState(`d = {"k": "hello {a|ng"}`);
    const found = pythonFStringOccurrenceInState(state, pos);
    expect(found).not.toBeNull();
    expect(found).toEqual(pythonFStringOccurrence(text, pos));
    expect(found).toMatchObject({ exprStart: text.lastIndexOf("{"), hasClosingBrace: false });
  });

  it("caches document text and line starts per Text snapshot", () => {
    const { state } = pythonSyntaxState(`s = "hello {na|"\n`);
    const doc = state.doc;
    const spy = vi.spyOn(Text.prototype, "toString");
    try {
      const text = documentText(doc);
      expect(text).toBe(`s = "hello {na"\n`);
      expect(documentText(doc)).toBe(text);
      expect(spy).toHaveBeenCalledTimes(1);
      const starts = documentLineStarts(doc);
      expect(starts).toEqual([0, text.length]);
      expect(documentLineStarts(doc)).toBe(starts);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("builds the virtual request from a snapshot with one document conversion", () => {
    const { text, pos, state } = pythonSyntaxState(`s = "hello {na|"\n`);
    const occurrence = pythonFStringOccurrenceInState(state, pos)!;
    const spy = vi.spyOn(Text.prototype, "toString");
    try {
      const first = buildFStringVirtualRequestFromDoc(state.doc, occurrence);
      expect(spy).toHaveBeenCalledTimes(1);
      const second = buildFStringVirtualRequestFromDoc(state.doc, occurrence);
      expect(spy).toHaveBeenCalledTimes(1);
      const expected = buildFStringVirtualRequest(text, occurrence);
      expect(first.text).toBe(expected.text);
      expect(second.text).toBe(expected.text);
      expect(second.pos).toEqual(expected.pos);
      expect(second.info).toEqual(expected.info);
      expect(documentLineStarts(state.doc)).toBe(documentLineStarts(state.doc));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

/** `markedText` after `name` is accepted for the word before the caret; null when the literal stays plain. */
function converted(markedText: string): string | null {
  const { text, pos } = marked(markedText);
  const occurrence = pythonFStringOccurrence(text, pos);
  if (!occurrence) return null;
  const { info } = buildFStringVirtualRequest(text, occurrence);
  const word = /\w*$/.exec(text.slice(0, pos))![0].length;
  const edits = [
    { from: info.prefixFrom, to: info.prefixTo, insert: info.insertPrefix },
    { from: pos - word, to: pos, insert: "name" },
    ...info.textBraces.map((at) => ({ from: at + 1, to: at + 1, insert: text[at]! })),
    ...(info.closeAt === null ? [] : [{ from: info.closeAt, to: info.closeAt, insert: "}" }]),
  ].sort((a, b) => a.from - b.from || a.to - b.to);
  return EditorState.create({ doc: text }).update({ changes: edits }).state.doc.toString();
}

describe("the text around the name in a converted Python string", () => {
  it.each([
    [`"Hello {na|, welcome"`, `f"Hello {name}, welcome"`],
    [`"{na| and {other}"`, `f"{name} and {other}"`],
    [`"<b>{na|</b> {other}"`, `f"<b>{name}</b> {other}"`],
    [`"{na|. See {other}"`, `f"{name}. See {other}"`],
    [`"{len(na|) items"`, `f"{len(name)} items"`],
    [`"{a if na| else b"`, `f"{a if name else b}"`],
    [`"{a if na| else 'no' (x)"`, `f"{a if name else 'no'} (x)"`],
    [`"{a if na| else f(x)[0].b. End"`, `f"{a if name else f(x)[0].b}. End"`],
    [`"{a if na| else -1"`, `f"{a if name else -1}"`],
    [`"{na|.txt"`, `f"{name}.txt"`],
    [`"{len(na| items"`, `f"{len(name} items"`],
  ])("closes the field after the name: %s", (from, to) => {
    expect(converted(from)).toBe(to);
  });

  it.each([
    [`"{na|:.2f} left"`, `f"{name:.2f} left"`],
    [`"{na|!r:>10} left"`, `f"{name!r:>10} left"`],
    [`"{na|:{width}} left"`, `f"{name:{width}} left"`],
    [`"{na|:{width}.{prec}f} left"`, `f"{name:{width}.{prec}f} left"`],
    [`"{na|: .2f} left"`, `f"{name: .2f} left"`],
    [`"{na|:%-d} left"`, `f"{name:%-d} left"`],
    [`"{na|.get('x', {})} left"`, `f"{name.get('x', {})} left"`],
    [`"{na| | {'a': 1}} left"`, `f"{name | {'a': 1}} left"`],
    [`"""{na|\n} left"""`, `f"""{name\n} left"""`],
    [`"{na|:YYYY-MM-DD}"`, `f"{name:YYYY-MM-DD}"`],
    [`"{len(na|} items"`, `f"{len(name} items"`],
    [`"{na|.join([f'{x}' for x in y])} left"`, `f"{name.join([f'{x}' for x in y])} left"`],
    [`"{(na| := 1)} left"`, `f"{(name := 1)} left"`],
    [`"{user.na|} left"`, `f"{user.name} left"`],
    [`"{f({na|})} left"`, `f"{f({name})} left"`],
    [`"""{f(na|,\n  b)} left"""`, `f"""{f(name,\n  b)} left"""`],
    [`"{na| + 1} left"`, `f"{name + 1} left"`],
    [`"{na| != 1} left"`, `f"{name != 1} left"`],
    [`"{na|['a}']} left"`, `f"{name['a}']} left"`],
    [`"{ na| } left"`, `f"{ name } left"`],
    [`"{1 if na| else 2}"`, `f"{1 if name else 2}"`],
    [`"{f({'a': na|})}"`, `f"{f({'a': name})}"`],
  ])("keeps a field that is already closed: %s", (from, to) => {
    expect(converted(from)).toBe(to);
  });

  it.each([
    [`'{"id": 1, "user": "{na|"}'`, `f'{{"id": 1, "user": "{name}"}}'`],
    [`'{"user": {"id": {na|}}'`, `f'{{"user": {{"id": {name}}}'`],
    [`'{"a": {"b": 1}} {na|'`, `f'{{"a": {{"b": 1}}}} {name}'`],
    [`"query { user(id: {na|) { id } }"`, `f"query {{ user(id: {name}) {{ id }} }}"`],
    [`r"\\d{3}-{na|"`, `fr"\\d{{3}}-{name}"`],
    [`"a {} b {na|"`, `f"a {{}} b {name}"`],
    [`":-} {na| :-{"`, `f":-}} {name} :-{{"`],
    [`"p{color: red} {na|"`, `f"p{{color: red}} {name}"`],
    [`"{na|{3}"`, `f"{name}{{3}}"`],
    [`"{na| - {other}, x}"`, `f"{name} - {other}, x}}"`],
    [`"{a: 1} {na|: 2}"`, `f"{{a: 1}} {name}: 2}}"`],
    [`r"\\p{Lu} {na|"`, `fr"\\p{{Lu}} {name}"`],
    [`"\\p{Lu} {na|"`, `f"\\p{{Lu}} {name}"`],
    [`"<i>{na|</i>}"`, `f"<i>{name}</i>}}"`],
    [`"{if} {na|"`, `f"{{if}} {name}"`],
  ])("doubles the braces of the text: %s", (from, to) => {
    expect(converted(from)).toBe(to);
  });

  it.each([
    [`"{first} {na|"`, `f"{first} {name}"`],
    [`"{user.first!r:>10} {na|"`, `f"{user.first!r:>10} {name}"`],
    [`"{now:%H:%M} {na|"`, `f"{now:%H:%M} {name}"`],
    [`"{total:{na|}} left"`, `f"{total:{name}} left"`],
    [`"{total:{width}.{na|}} left"`, `f"{total:{width}.{name}} left"`],
    [`"{total:{na|"`, `f"{total:{name}"`],
    [`"{total:{width}.{prec}f} {na|"`, `f"{total:{width}.{prec}f} {name}"`],
    [`"{len(x)} {na|"`, `f"{len(x)} {name}"`],
    [`"{d['k']} {a + b} {f({'a': 1})} {na|"`, `f"{d['k']} {a + b} {f({'a': 1})} {name}"`],
    [`"{items[0]:>{na|}}"`, `f"{items[0]:>{name}}"`],
    [`"{now:YYYY-MM-DD} {na|"`, `f"{now:YYYY-MM-DD} {name}"`],
    [`r"C:\\run{run_id}-{na|"`, `fr"C:\\run{run_id}-{name}"`],
    [`"run \\\\\\n{image} {na|"`, `f"run \\\\\\n{image} {name}"`],
    [`"{day:%-d} {na|"`, `f"{day:%-d} {name}"`],
    [`"{नाम} {na|"`, `f"{नाम} {name}"`],
    [`"\\n{first} {na|"`, `f"\\n{first} {name}"`],
    [`"{{literal}} {na|"`, `f"{{literal}} {name}"`],
    [`"{{{na|}}}"`, `f"{{{name}}}"`],
    [`"\\N{EM DASH} {na|"`, `f"\\N{EM DASH} {name}"`],
  ])("keeps what is written for an f-string: %s", (from, to) => {
    expect(converted(from)).toBe(to);
  });

  it.each([
    `'{"user": na|}'`,
    `'{"user": "na|"}'`,
    `"{ {{na|"`,
    `"{ id, na|"`,
    `"{ user na| }"`,
    `"{price:na|}"`,
    `"{price!na|}"`,
  ])("does not take text for a field: %s", (raw) => {
    expect(converted(raw)).toBeNull();
  });

  it("reads a long string in one pass", () => {
    const text = `s = r"""${"\\\\d{3} {a: [1]}\\n".repeat(8000)}{na"""`;
    const start = performance.now();
    expect(pythonFStringOccurrence(text, text.length - 3)?.textBraces).toHaveLength(32000);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("leaves a docstring plain", () => {
    const docstrings = [`"""Doc {na|"""`, `def f():\n    """Doc {na|"""`, `class A:\n    # note\n    "Doc " "{na|"`];
    for (const raw of docstrings) {
      const { state, pos } = pythonSyntaxState(raw);
      expect(pythonFStringOccurrenceInState(state, pos), raw).toBeNull();
    }
    const { state, pos } = pythonSyntaxState(`def f():\n    x = 1\n    "text {na|"`);
    expect(pythonFStringOccurrenceInState(state, pos)).not.toBeNull();
  });

  it("finds the same braces in the syntax tree", () => {
    const { state, text, pos } = pythonSyntaxState(`x = 1\ns = '{"id": {na|, "b": 1}'`);
    const found = pythonFStringOccurrenceInState(state, pos);
    expect(found?.textBraces).toEqual([text.indexOf("{"), text.indexOf("}")]);
    expect(found).toEqual(pythonFStringOccurrence(text, pos));
  });
});

describe("Python f-string virtual request", () => {
  it("adds the f prefix and inactive closing brace and maps item ranges to the real document", () => {
    const doc = `s = "hello {na"\n`;
    const caret = doc.indexOf("na") + 2;
    const occurrence = pythonFStringOccurrence(doc, caret)!;
    const request = buildFStringVirtualRequest(doc, occurrence);
    expect(request.text).toBe(`s = f"hello {na}"\n`);
    expect(request.pos).toEqual({ line: 0, col: 15 });
    expect(request.info).toEqual({ prefixFrom: 4, prefixTo: 4, insertPrefix: "f", closeAt: 14, textBraces: [] });
    const mapped = request.mapItem(
      item({
        replaceRange: { start: { line: 0, col: 13 }, end: { line: 0, col: 15 } },
        additionalEdits: [{ range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, new_text: "import x\n" }],
      }),
    );
    expect(mapped.replaceRange).toEqual({ start: { line: 0, col: 12 }, end: { line: 0, col: 14 } });
    expect(mapped.additionalEdits[0]!.range).toEqual({
      start: { line: 0, col: 0 },
      end: { line: 0, col: 0 },
    });
  });

  it("keeps an existing closing brace and handles r and u prefixes", () => {
    const closedDoc = `s = "hello {na}"\n`;
    const closedCaret = closedDoc.indexOf("}")!;
    const closed = buildFStringVirtualRequest(closedDoc, pythonFStringOccurrence(closedDoc, closedCaret)!);
    expect(closed.text).toBe(`s = f"hello {na}"\n`);
    expect(closed.pos).toEqual({ line: 0, col: 15 });
    expect(closed.info.closeAt).toBeNull();

    const rawDoc = `s = r"hello {na"\n`;
    const rawCaret = rawDoc.lastIndexOf('"');
    const raw = buildFStringVirtualRequest(rawDoc, pythonFStringOccurrence(rawDoc, rawCaret)!);
    expect(raw.text).toBe(`s = fr"hello {na}"\n`);
    expect(raw.info).toEqual({ prefixFrom: 4, prefixTo: 5, insertPrefix: "fr", closeAt: 15, textBraces: [] });

    const unicodeDoc = `s = u"hello {na"\n`;
    const unicodeCaret = unicodeDoc.lastIndexOf('"');
    const unicode = buildFStringVirtualRequest(unicodeDoc, pythonFStringOccurrence(unicodeDoc, unicodeCaret)!);
    expect(unicode.text).toBe(`s = f"hello {na}"\n`);
    expect(unicode.info).toEqual({ prefixFrom: 4, prefixTo: 5, insertPrefix: "f", closeAt: 15, textBraces: [] });
  });

  it("maps a multi-line triple-quoted literal with and without an inserted closing brace", () => {
    const openDoc = `x = 1\ns = """hello\n{na"""\ny = 2\n`;
    const openCaret = openDoc.indexOf("na") + 2;
    const open = buildFStringVirtualRequest(openDoc, pythonFStringOccurrence(openDoc, openCaret)!);
    expect(open.text).toBe(`x = 1\ns = f"""hello\n{na}"""\ny = 2\n`);
    expect(open.pos).toEqual({ line: 2, col: 3 });
    expect(open.info).toEqual({ prefixFrom: 10, prefixTo: 10, insertPrefix: "f", closeAt: 22, textBraces: [] });

    const closedDoc = `x = 1\ns = """hello\n{na}"""\ny = 2\n`;
    const closedCaret = closedDoc.indexOf("}");
    const closed = buildFStringVirtualRequest(closedDoc, pythonFStringOccurrence(closedDoc, closedCaret)!);
    expect(closed.text).toBe(`x = 1\ns = f"""hello\n{na}"""\ny = 2\n`);
    expect(closed.pos).toEqual({ line: 2, col: 3 });
    expect(closed.info).toEqual({ prefixFrom: 10, prefixTo: 10, insertPrefix: "f", closeAt: null, textBraces: [] });
  });

  it("maps multi-line raw and unicode prefixed literals", () => {
    const rawDoc = `x = 1\ns = r"""hello\n{na"""\ny = 2\n`;
    const rawCaret = rawDoc.indexOf("na") + 2;
    const raw = buildFStringVirtualRequest(rawDoc, pythonFStringOccurrence(rawDoc, rawCaret)!);
    expect(raw.text).toBe(`x = 1\ns = fr"""hello\n{na}"""\ny = 2\n`);
    expect(raw.pos).toEqual({ line: 2, col: 3 });
    expect(raw.info).toEqual({ prefixFrom: 10, prefixTo: 11, insertPrefix: "fr", closeAt: 23, textBraces: [] });

    const unicodeDoc = `x = 1\ns = u"""hello\n{na"""\ny = 2\n`;
    const unicodeCaret = unicodeDoc.indexOf("na") + 2;
    const unicode = buildFStringVirtualRequest(unicodeDoc, pythonFStringOccurrence(unicodeDoc, unicodeCaret)!);
    expect(unicode.text).toBe(`x = 1\ns = f"""hello\n{na}"""\ny = 2\n`);
    expect(unicode.pos).toEqual({ line: 2, col: 3 });
    expect(unicode.info).toEqual({ prefixFrom: 10, prefixTo: 11, insertPrefix: "f", closeAt: 23, textBraces: [] });
  });

  it("maps an unterminated single-quoted literal whose body ends at the newline", () => {
    const doc = `s = "hello {na\nx = 1\n`;
    const caret = doc.indexOf("na") + 2;
    const request = buildFStringVirtualRequest(doc, pythonFStringOccurrence(doc, caret)!);
    expect(request.text).toBe(`s = f"hello {na}\nx = 1\n`);
    expect(request.pos).toEqual({ line: 0, col: 15 });
    expect(request.info).toEqual({ prefixFrom: 4, prefixTo: 4, insertPrefix: "f", closeAt: 14, textBraces: [] });
  });

  it("maps item ranges before, inside and after a multi-line literal", () => {
    const doc = `x = 1\ns = """hello\n{na"""\ny = 2\n`;
    const caret = doc.indexOf("na") + 2;
    const request = buildFStringVirtualRequest(doc, pythonFStringOccurrence(doc, caret)!);
    expect(request.pos).toEqual({ line: 2, col: 3 });
    const mapped = request.mapItem(
      item({
        replaceRange: { start: { line: 2, col: 0 }, end: { line: 2, col: 4 } },
        replaceRangeTab: { start: { line: 1, col: 4 }, end: { line: 1, col: 9 } },
        additionalEdits: [
          { range: { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } }, new_text: "import x\n" },
          { range: { start: { line: 3, col: 2 }, end: { line: 3, col: 5 } }, new_text: "y = 3" },
        ],
      }),
    );
    expect(mapped.replaceRange).toEqual({ start: { line: 2, col: 0 }, end: { line: 2, col: 3 } });
    expect(mapped.replaceRangeTab).toEqual({ start: { line: 1, col: 4 }, end: { line: 1, col: 8 } });
    expect(mapped.additionalEdits.map((edit) => edit.range)).toEqual([
      { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } },
      { start: { line: 3, col: 2 }, end: { line: 3, col: 5 } },
    ]);
  });
});

describe("Python f-string completion in the editor", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
    setInvokeRoute(null);
    useProject.setState({ settings: null });
    clearBackoffs();
  });

  interface SnapshotCall {
    path: string;
    text: string;
    pos: { line: number; col: number };
  }

  type SnapshotReply = CompletionItem[] | (() => CompletionItem[] | Promise<CompletionItem[]>);

  function mountPython(
    doc: string,
    caret: number,
    snapshotReply: SnapshotReply,
    lspReply: CompletionItem[] = [],
    syntax = false,
  ) {
    // The tests accept explicitly themselves; a sole candidate would otherwise be auto-inserted after 80ms.
    useProject.setState({ settings: { editor: { completion: { autoInsertSingle: false } } } as unknown as Settings });
    const snapshotCalls: SnapshotCall[] = [];
    const lspCalls: unknown[] = [];
    const stats = { docTransactions: 0 };
    setInvokeRoute((cmd, args) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_snapshot_completion") {
        const call = args as unknown as SnapshotCall & { request: unknown };
        snapshotCalls.push({ path: call.path, text: call.text, pos: call.pos });
        return Promise.resolve(typeof snapshotReply === "function" ? snapshotReply() : snapshotReply);
      }
      if (cmd === "lsp_completion") {
        lspCalls.push(args);
        return Promise.resolve({ isIncomplete: false, items: lspReply });
      }
      return Promise.resolve(null);
    });
    const base = EditorState.create({
      doc,
      selection: { anchor: caret },
      extensions: [
        ...(syntax ? [python] : []),
        lspDoc.of({ doc: 981, path: "/p/main.py", language: "python", uiMode: "Python", readOnly: false }),
        completionExtension(),
        EditorView.updateListener.of((u) => {
          stats.docTransactions += u.transactions.filter((tr) => tr.docChanged).length;
        }),
      ],
    });
    view = new EditorView({
      state: syntax ? completedSyntaxState(base) : base,
      parent: document.body,
    });
    return { view, snapshotCalls, lspCalls, stats };
  }

  async function waitForLookup(target: EditorView, ...labels: string[]) {
    await vi.waitFor(() => expect(currentCompletions(target.state).map((c) => c.label)).toEqual(labels));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  it("asks the server with a virtual f-string and accepts all edits in one transaction", async () => {
    const doc = `s = "hello {"\n`;
    const caret = doc.indexOf("{") + 1;
    const { view: v, snapshotCalls, stats } = mountPython(doc, caret, [item()]);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]).toMatchObject({
      path: "/p/main.py",
      text: `s = f"hello {}"\n`,
      pos: { line: 0, col: 13 },
    });
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {name}"\n`);
    expect(v.state.selection.main.head).toBe(`s = f"hello {name}"`.indexOf("}") + 1);
    expect(stats.docTransactions).toBe(1);
  });

  it("maps the server's replace range back to the real document before accepting", async () => {
    const doc = `s = "hello {na"\n`;
    const caret = doc.indexOf("na") + 2;
    const reply = item({
      label: "name",
      insertText: "name",
      replaceRange: { start: { line: 0, col: 13 }, end: { line: 0, col: 15 } },
    });
    const { view: v, snapshotCalls, stats } = mountPython(doc, caret, [reply]);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]!.text).toBe(`s = f"hello {na}"\n`);
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {name}"\n`);
    expect(stats.docTransactions).toBe(1);
  });

  it("does not add a second closing brace when one is already there", async () => {
    const doc = `s = "hello {na}"\n`;
    const caret = doc.indexOf("}");
    const { view: v, snapshotCalls } = mountPython(doc, caret, [item()]);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]).toMatchObject({ text: `s = f"hello {na}"\n`, pos: { line: 0, col: 15 } });
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {name}"\n`);
  });

  it("converts a raw string with an fr prefix", async () => {
    const doc = `s = r"hello {na"\n`;
    const caret = doc.lastIndexOf('"');
    const { view: v, snapshotCalls } = mountPython(doc, caret, [item()]);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]!.text).toBe(`s = fr"hello {na}"\n`);
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = fr"hello {name}"\n`);
  });

  it.each([
    [`s = "Hello {na|, welcome"\n`, `s = f"Hello {na}, welcome"\n`, `s = f"Hello {name}, welcome"\n`],
    [`s = "{na|me{3}"\n`, `s = f"{name}_3_"\n`, `s = f"{nameme}{{3}}"\n`],
    [`s = '{"id": 1, "a": "{na|"}'\n`, `s = f'_"id": 1, "a": "{na}"_'\n`, `s = f'{{"id": 1, "a": "{name}"}}'\n`],
  ])("keeps the text around the name: %s", async (from, virtual, to) => {
    const { text, pos } = marked(from);
    const { view: v, snapshotCalls, stats } = mountPython(text, pos, [item()], [], true);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]!.text).toBe(virtual);
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(to);
    expect(v.state.selection.main.head).toBe(to.indexOf("{name") + (from.includes("|me") ? 5 : 6));
    expect(stats.docTransactions).toBe(1);
  });

  it("asks the server with a virtual f-string from the syntax tree on a dict line", async () => {
    const doc = `d = {"a": "val {na"}\n`;
    const caret = doc.indexOf("na") + 2;
    const { view: v, snapshotCalls, stats } = mountPython(doc, caret, [item()], [], true);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    const virtual = `d = {"a": f"val {na}"}\n`;
    expect(snapshotCalls[0]).toMatchObject({
      path: "/p/main.py",
      text: virtual,
      pos: { line: 0, col: virtual.indexOf("na") + 2 },
    });
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`d = {"a": f"val {name}"}\n`);
    expect(stats.docTransactions).toBe(1);
  });

  it("does not use an f-string request for a name in a dict literal with the syntax tree", async () => {
    const doc = `d = {"a": 1, "b": na}\n`;
    const caret = doc.indexOf("na") + 2;
    const { view: v, snapshotCalls, lspCalls } = mountPython(doc, caret, [item()], [item()], true);
    explicitCompletion(v);
    await vi.waitFor(() => expect(lspCalls).toHaveLength(1));
    await waitForLookup(v, "name");
    expect(snapshotCalls).toHaveLength(0);
    expect(v.state.doc.toString()).toBe(doc);
  });

  it("opens for a name typed after `{`, not for the brace alone", async () => {
    const doc = `s = "hello "\n`;
    const caret = doc.lastIndexOf('"');
    const { view: v, snapshotCalls } = mountPython(doc, caret, [item()]);
    const type = (at: number, insert: string) =>
      v.dispatch({ changes: { from: at, insert }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    type(caret, "{");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(snapshotCalls).toHaveLength(0);
    type(caret + 1, "n");
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]).toMatchObject({ text: `s = f"hello {n}"\n`, pos: { line: 0, col: 14 } });
  });

  it("leaves completion inside an existing f-string on the normal LSP request", async () => {
    const doc = `s = f"hello {na}"\n`;
    const caret = doc.indexOf("}");
    const { view: v, snapshotCalls, lspCalls } = mountPython(doc, caret, [item()], [item()]);
    startCompletion(v);
    await vi.waitFor(() => expect(lspCalls).toHaveLength(1));
    expect(snapshotCalls).toHaveLength(0);
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {name}"\n`);
  });

  it("does not use f-string completion for a bytes literal", async () => {
    const doc = `s = b"hello {"\n`;
    const caret = doc.indexOf("{") + 1;
    const { view: v, snapshotCalls } = mountPython(doc, caret, [item()]);
    explicitCompletion(v);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(snapshotCalls).toHaveLength(0);
    expect(v.state.doc.toString()).toBe(doc);
  });

  const failureReplies: [string, () => CompletionItem[] | Promise<CompletionItem[]>][] = [
    ["empty server list", () => []],
    ["unavailable server", () => Promise.reject({ kind: "unavailable", message: "no server" })],
  ];

  it.each(failureReplies)("returns no suggestions without crashing on an %s", async (_name, reply) => {
    const doc = `s = "hello {"\n`;
    const caret = doc.indexOf("{") + 1;
    const { view: v, snapshotCalls } = mountPython(doc, caret, reply);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(completionStatus(v.state)).toBeNull();
    expect(currentCompletions(v.state)).toHaveLength(0);
    expect(v.state.doc.toString()).toBe(doc);
  });

  it("inserts a snippet inside the completion transaction too", async () => {
    const doc = `s = "hello {"\n`;
    const caret = doc.indexOf("{") + 1;
    const snippet = item({
      label: "func",
      kind: "function",
      insertText: "func(${1:x})",
      isSnippet: true,
    });
    const { view: v, stats } = mountPython(doc, caret, [snippet]);
    explicitCompletion(v);
    await waitForLookup(v, "func");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {func(x)}"\n`);
    expect(stats.docTransactions).toBe(1);
  });
});
