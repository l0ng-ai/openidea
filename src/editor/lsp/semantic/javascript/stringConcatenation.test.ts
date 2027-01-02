import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { JS_STRING_CONCATENATION_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  stringConcatenationExtension,
  stringConcatenationFixes,
  stringConcatenationIntentions,
  stringConcatenations,
} from "./stringConcatenation";

const INTENTION_ID = "javascript.replaceWithTemplateString";
const MESSAGE = "String concatenation is used instead of template literal";
const LABEL = "Replace with template string";
const PATH = "/p/a.ts";

const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");
await ensureLanguageSemantics("python");

/** Turns the inspection on or off in the default profile. */
function setEnabled(enabled: boolean) {
  const profile = { [JS_STRING_CONCATENATION_INSPECTION]: { enabled } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => setEnabled(true));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  language?: Extension;
  path?: string;
  languageId?: string;
  uiMode?: string;
  plugin?: boolean;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, options: MountOptions = {}) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = {
    doc: 3,
    path: options.path ?? PATH,
    language: options.languageId ?? "typescript",
    uiMode: options.uiMode ?? "typescript",
    readOnly: options.readOnly ?? false,
  };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [
      lspDoc.of(ctx),
      options.language ?? javascript({ typescript: true, jsx: true }),
      ...(options.plugin ? [stringConcatenationExtension()] : []),
      ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

/** The document after the action at `¦`, or null when it isn't offered. */
function replace(marked: string, options?: MountOptions): string | null {
  const view = mount(marked, options);
  const action = stringConcatenationIntentions(view)[0];
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

const offsetsOf = (view: EditorView, needle: string) => {
  const from = view.state.doc.toString().indexOf(needle);
  return { from, to: from + needle.length };
};

const needleRange = (view: EditorView, needle: string) => {
  const { from, to } = offsetsOf(view, needle);
  return offsetsToRange(view.state.doc, from, to);
};

/** The parsed state of `code`, as the matcher sees it. */
function stateOf(code: string): EditorState {
  const state = EditorState.create({ doc: code, extensions: [javascript({ typescript: true, jsx: true })] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({}).state;
}

/** The rewritten code when `code` holds exactly one string concatenation, or null. */
function matched(code: string): string | null {
  const state = stateOf(code);
  const [found, ...rest] = stringConcatenations(state);
  if (!found || rest.length) return null;
  return state.update({ changes: { from: found.from, to: found.to, insert: found.insert } }).state.doc.toString();
}

describe("stringConcatenations", () => {
  it("finds chains with their template literals", () => {
    const doc = 'const s = "result: " + a + ".";\nconst t = "x" + y;';
    const first = doc.indexOf('"result: "');
    const second = doc.indexOf('"x"');
    const firstInsert = "`result: ${a}.`";
    const secondInsert = "`x${y}`";
    expect(stringConcatenations(stateOf(doc))).toEqual([
      {
        from: first,
        to: first + '"result: " + a + "."'.length,
        insert: firstInsert,
        caret: first + firstInsert.length,
      },
      {
        from: second,
        to: second + '"x" + y'.length,
        insert: secondInsert,
        caret: second + secondInsert.length,
      },
    ]);
  });

  it("reports only the outermost expression of a left-nested chain", () => {
    expect(stringConcatenations(stateOf('"a" + b + " " + c')).map((found) => found.insert)).toEqual(["`a${b} ${c}`"]);
  });
});

describe("the template literal", () => {
  it.each([
    ["a prefix and suffix", '"result: " + a + "."', "`result: ${a}.`"],
    ["a single expression", '"a" + b', "`a${b}`"],
    ["several expressions", '"a" + b + " " + c', "`a${b} ${c}`"],
    ["a single-quoted prefix", "'result: ' + a", "`result: ${a}`"],
    ["no spaces", '"a"+b', "`a${b}`"],
    ["a line break", '"a" +\n  b', "`a${b}`"],
    ["a number literal operand", '"a" + 1 + b', "`a${1}${b}`"],
    ["boolean and null operands", '"a" + b + true + null', "`a${b}${true}${null}`"],
    ["an undefined operand", '"a" + b + undefined', "`a${b}${undefined}`"],
    ["a parenthesized operand", '"a" + (b + c)', "`a${(b + c)}`"],
    ["a parenthesized sequence", '"a" + (b, c)', "`a${(b, c)}`"],
    ["a parenthesized variable", '"a" + (b)', "`a${(b)}`"],
    ["member expressions", '"x=" + obj.foo + arr[0] + obj.a.b', "`x=${obj.foo}${arr[0]}${obj.a.b}`"],
    ["nested calls", '"x=" + f(g(b)) + obj.m()', "`x=${f(g(b))}${obj.m()}`"],
    ["a template literal operand", '"a" + `b${c}`', "`a${`b${c}`}`"],
    ["a template literal without substitutions", '"a" + `b`', "`a${`b`}`"],
    ["a comment inside the string", '"a /* c */" + b', "`a /* c */${b}`"],
    ["a trailing comment after the chain", '"a" + b /* c */', "`a${b}` /* c */"],
  ])("rewrites %s", (_, code, expected) => {
    expect(matched(code)).toBe(expected);
  });

  it.each([
    ["an escaped double quote in a double-quoted string", String.raw`"say \"hi\"" + name`, '`say "hi"${name}`'],
    ["an escaped single quote in a single-quoted string", String.raw`'it\'s' + name`, "`it's${name}`"],
    ["an escaped single quote in a double-quoted string", String.raw`"it\'s" + name`, "`it\\'s${name}`"],
    ["an escaped double quote in a single-quoted string", String.raw`'say \"hi\"' + name`, '`say \\"hi\\"${name}`'],
    ["a raw backtick", '"a`b" + c', "`a\\`b${c}`"],
    ["a raw interpolation start", '"a${b}" + c', "`a\\${b}${c}`"],
    ["a null escape", String.raw`"a\0b" + c`, "`a\\0b${c}`"],
    ["a newline escape", String.raw`"a\nb" + c`, "`a\\nb${c}`"],
    ["a backslash escape", String.raw`"a\\b" + c`, "`a\\\\b${c}`"],
    ["a backslash before an escaped quote", String.raw`"a\\\"b" + c`, '`a\\\\"b${c}`'],
    ["hex and unicode escapes", String.raw`"\x41\u0041" + c`, "`\\x41\\u0041${c}`"],
    ["a line continuation", '"a\\\nb" + c', "`a\\\nb${c}`"],
    ["a regex-like escape", String.raw`"\/\d" + c`, "`\\/\\d${c}`"],
  ])("converts %s in a literal", (_, code, expected) => {
    expect(matched(code)).toBe(expected);
  });

  it.each([
    ["a $ before a brace", '"$" + "{x}" + a', "`\\${x}${a}`"],
    ["a $ and a brace around an empty string", `"$" + "" + '{x}' + a`, "`\\${x}${a}`"],
    ["an escaped backslash and a $ before a brace", String.raw`"\\$" + "{x}" + a`, "`\\\\\\${x}${a}`"],
    ["an escaped $ before a brace", String.raw`"\$" + "{x}" + a`, "`\\${x}${a}`"],
    ["a $ before an expression", '"$" + a + "{x}"', "`$${a}{x}`"],
    ["a null escape before a digit", String.raw`"\0" + "1" + a`, "`\\x001${a}`"],
    ["an escaped backslash and a zero before a digit", String.raw`"\\0" + "1" + a`, "`\\\\01${a}`"],
    ["a null escape before a number", String.raw`"\0" + 1 + a`, "`\\0${1}${a}`"],
    ["a split closing script tag", '"<script src=" + a + "></scr" + "ipt>"', "`<script src=${a}><\\/script>`"],
    ["a closing script tag in one literal", '"<b>" + "</script>" + a', "`<b></script>${a}`"],
  ])("keeps the value of adjacent literals with %s", (_, code, expected) => {
    expect(matched(code)).toBe(expected);
  });

  it.each([
    ["a chain not starting with a string literal", 'a + "b"'],
    ["a longer chain not starting with a string literal", 'a + "b" + c'],
    ["a parenthesized leftmost string", '("a") + b'],
    ["a template literal first", "`a` + b"],
    ["constant strings only", '"a" + "b"'],
    ["three constant strings", '"a" + "b" + "c"'],
    ["a string and a number", '"a" + 1'],
    ["a number and a string", '1 + "a"'],
    ["a string with booleans and null", '"a" + true + null'],
    ["a string with a number and a boolean", '"a" + 1 + true'],
    ["a comment before the operator", '"a" /* c */ + b'],
    ["a comment after the operator", '"a" + /* c */ b'],
    ["a comment between operands", '"a" + b + /* c */ d'],
    ["a line comment inside the chain", '"a" + b // c\n + d'],
    ["a comment inside an operand", '"a" + f(/* c */ b)'],
    ["a legacy octal escape", String.raw`"a\1" + b`],
    ["a legacy octal zero escape", String.raw`"a\08" + b`],
    ["a backslash-eight escape", String.raw`"a\8" + b`],
    ["an incomplete chain", '"a" +'],
    ["an incomplete chain with more operands", '"a" + b +'],
    ["an unterminated string", '"a + b'],
    ["an unclosed parenthesis", '"a" + (b'],
    ["a comparison", '"a" == b'],
    ["another operator", '"a" - b'],
  ])("leaves %s alone", (_, code) => {
    expect(matched(code)).toBeNull();
  });

  it("leaves a too-long chain alone", () => {
    const chain = Array.from({ length: 51 }, (_, i) => (i === 0 ? '"a"' : `v${i}`)).join(" + ");
    expect(matched(chain)).toBeNull();
    const allowed = Array.from({ length: 50 }, (_, i) => (i === 0 ? '"a"' : `v${i}`)).join(" + ");
    expect(matched(allowed)).not.toBeNull();
  });

  it("leaves a deeply nested operand alone", () => {
    const deep = "f(".repeat(21) + "b" + ")".repeat(21);
    expect(matched(`"a" + ${deep}`)).toBeNull();
  });
});

describe("Replace with template string", () => {
  it("offers the action at the caret with its label and icon, and no quick-fix mark", () => {
    const view = mount('const s = ¦"result: " + a + ".";');
    const [action, ...rest] = stringConcatenationIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
    });
    expect(action?.quickFix).toBeUndefined();
  });

  it.each([
    ["the first string", 'const s = ¦"result: " + a + ".";'],
    ["the first operator", 'const s = "result: " ¦+ a + ".";'],
    ["an operand", 'const s = "result: " + ¦a + ".";'],
    ["the last operator", 'const s = "result: " + a ¦+ ".";'],
    ["the end", 'const s = "result: " + a + "."¦;'],
  ])("is offered with the caret on %s", (_, code) => {
    expect(replace(code)).toBe("const s = `result: ${a}.`;");
  });

  it("rewrites a bare chain", () => {
    expect(replace('¦"result: " + a + "."')).toBe("`result: ${a}.`");
  });

  it("rewrites the concatenation closest to a caret inside a nested chain", () => {
    expect(replace('const s = "a" + f(¦"x" + y);')).toBe('const s = "a" + f(`x${y}`);');
  });

  it("leaves the caret at the end of the template literal", () => {
    const view = mount('const s = ¦"a" + b;');
    void stringConcatenationIntentions(view)[0]!.run();
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("const s = `a${b}`");
    expect(view.state.sliceDoc(head)).toBe(";");
  });

  it("isn't offered away from a concatenation or in a rejected form", () => {
    expect(replace("const s = 1;¦")).toBeNull();
    expect(replace('const s = ¦"a" + "b";')).toBeNull();
    expect(replace('const s = ¦a + "b";')).toBeNull();
    expect(replace('const s = "a" + /* ¦c */ b;')).toBeNull();
    expect(replace('const s = "a" + ¦"b";')).toBeNull();
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(stringConcatenationIntentions(mount('const s = ¦"a" + b;', options))).toEqual([]);
    }
    expect(stringConcatenationIntentions(mount('const s = ¦"a" + b¦;'))).toEqual([]);
    expect(stringConcatenationIntentions(mount('const s = "a" + b¦;')).map((a) => a.label)).toEqual([LABEL]);
  });

  it("aborts when the document changed while the action waited", () => {
    const view = mount('const s = "a" + ¦b;');
    const action = stringConcatenationIntentions(view)[0]!;
    view.dispatch({ changes: { from: 10, to: 13, insert: "x" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("const s = x + b;");
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount('const s = "a" + ¦b; const x = 0;');
    const action = stringConcatenationIntentions(view)[0]!;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    void action.run();
    expect(view.state.doc.toString()).toBe('const s = "a" + b; const x = 0;');
  });
});

describe("quick fixes", () => {
  it("fixes the concatenation of a diagnostic range", () => {
    const view = mount('const s = "result: " + a + ".";');
    const { from, to } = offsetsOf(view, '"result: " + a + "."');
    const [fix, ...rest] = stringConcatenationFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("const s = `result: ${a}.`;");
  });

  it("returns a fix for each concatenation in a wider range, and none for other code", () => {
    const view = mount('const s = "a" + b; const t = "x" + y; const u = a + "b";');
    const start = offsetsOf(view, '"a" + b').from;
    const end = offsetsOf(view, '"x" + y').to;
    expect(stringConcatenationFixes(view, start, end).map((f) => f.label)).toEqual([LABEL, LABEL]);
    const unrelated = offsetsOf(view, 'a + "b"');
    expect(stringConcatenationFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("fixes only the concatenation a range names when chains are nested", () => {
    const view = mount('const s = "a" + f("x" + y);');
    const outer = offsetsOf(view, '"a" + f("x" + y)');
    expect(stringConcatenationFixes(view, outer.from, outer.to).map((f) => f.label)).toEqual([LABEL]);
    const inner = offsetsOf(view, '"x" + y');
    const [fix, ...rest] = stringConcatenationFixes(view, inner.from, inner.to);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe('const s = "a" + f(`x${y}`);');
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount('const s = "a" + b;');
    const { from, to } = offsetsOf(view, '"a" + b');
    const [fix] = stringConcatenationFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe('const s = "a" + b; // changed');
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount('const s = "a" + b;', options);
      const { from, to } = offsetsOf(view, '"a" + b');
      expect(stringConcatenationFixes(view, from, to)).toEqual([]);
    }
  });
});

describe("in the JavaScript semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount('const s = ¦"a" + b;');
    const text = view.state.doc.toString();
    const from = text.indexOf('"a" + b');
    const semantics = languageSemantics("typescript")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, from, from + '"a" + b'.length).map((i) => i.id)).toEqual([INTENTION_ID]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount('const s = ¦"a" + b;');
    const text = view.state.doc.toString();
    const from = text.indexOf('"a" + b');
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, from, from + '"a" + b'.length).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("reports string concatenations after a pause, and ignores constant-only chains", async () => {
    const view = open('const s = "result: " + a + ".";\nconst t = "a" + "b";\nconst u = "n" + 1;\n');
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: needleRange(view, '"result: " + a + "."'),
        severity: "hint",
        message: MESSAGE,
        source: "JavaScript and TypeScript",
        code: JS_STRING_CONCATENATION_INSPECTION,
      },
    ]);
  });

  it("reports concatenations in JSX expressions", async () => {
    const view = open('const el = <A v={"a" + b} />;\ntype T = "a" | "b";\n');
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      expect.objectContaining({ range: needleRange(view, '"a" + b'), severity: "hint", message: MESSAGE }),
    ]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open('const s = "a" + b;\nconst t = "c" + d;\n');
    await settle();
    const doc = view.state.doc;
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(doc, d.range))).toEqual([
      offsetsOf(view, '"a" + b'),
      offsetsOf(view, '"c" + d'),
    ]);
    const first = rangeToOffsets(doc, diagnosticsFor(PATH)[0]!.range);
    void stringConcatenationFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe('const s = `a${b}`;\nconst t = "c" + d;\n');
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, '"c" + d'),
    ]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open('const s = "a" + b;\n');
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const { from, to } = offsetsOf(view, '"a" + b');
    expect(stringConcatenationFixes(view, from, to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(stringConcatenationFixes(view, from, to)).toHaveLength(1);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    const view = open('const s = "a" + b;\n');
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, '"a" + b');
    expect(stringConcatenationFixes(view, from, to)).toHaveLength(1);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/index.js";
    open('const s = "a" + b;\n', { path, languageId: "javascript", uiMode: "javascript" });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });
});

describe("in a Svelte component", () => {
  const SVELTE_PATH = "/p/a.svelte";
  const svelte: MountOptions = { language: svelteLanguage, path: SVELTE_PATH, languageId: "svelte", uiMode: "svelte" };

  it("rewrites string concatenations in the script and in template expressions", () => {
    expect(replace('<script>const s = ¦"a" + b;</script>', svelte)).toBe("<script>const s = `a${b}`;</script>");
    expect(replace('<p>{ ¦"a" + b }</p>', svelte)).toBe("<p>{ `a${b}` }</p>");
  });

  it("reports them in the script and in template expressions", async () => {
    vi.useFakeTimers();
    const view = mount('<p>{ "a" + b }</p>\n<script>const s = "x" + y;</script>\n', { ...svelte, plugin: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(diagnosticsFor(SVELTE_PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, '"a" + b'),
      offsetsOf(view, '"x" + y'),
    ]);
  });
});
