import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { quotePropertyNamesIntentions } from "./quotePropertyNames";

const QUOTE = "javascript.quotePropertyNames";
const UNQUOTE = "javascript.unquotePropertyNames";
const QUOTE_LABEL = "Quote property names";
const UNQUOTE_LABEL = "Unquote property names";

const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  language?: Extension;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, options: MountOptions = {}) {
  const parts = marked.split("¦");
  const anchor = parts[0]!.length;
  const ctx: EditorDocContext = {
    doc: 3,
    path: "/p/a.tsx",
    language: "typescript",
    uiMode: "typescript",
    readOnly: options.readOnly ?? false,
  };
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [
      lspDoc.of(ctx),
      options.language ?? javascript({ typescript: true, jsx: true }),
      ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const actionsOf = (view: EditorView) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).filter((i) => [QUOTE, UNQUOTE].includes(i.id));

/** The code after the action `id` at `¦`, with the new caret as `¦`, or null when none is offered. */
function rewritten(marked: string, id: string): string | null {
  const view = mount(marked);
  const action = actionsOf(view).find((i) => i.id === id);
  if (!action) return null;
  void action.run();
  const { head } = view.state.selection.main;
  return `${view.state.sliceDoc(0, head)}¦${view.state.sliceDoc(head)}`;
}

const quote = (marked: string) => rewritten(marked, QUOTE);
const unquote = (marked: string) => rewritten(marked, UNQUOTE);

describe("Quote property names", () => {
  it.each([
    ["an identifier", "const o = {¦foo: 1};", 'const o = {¦"foo": 1};'],
    ["several properties", "const o = {¦a: 1, b: 2};", 'const o = {¦"a": 1, "b": 2};'],
    ["a key with $, _ and digits", "const o = {¦$el: 1, _x: 2, a1: 3};", 'const o = {¦"$el": 1, "_x": 2, "a1": 3};'],
    ["keyword keys", "const o = {¦class: 1, if: 2, default: 3};", 'const o = {¦"class": 1, "if": 2, "default": 3};'],
    ["a method", "const o = {¦m() {}};", 'const o = {¦"m"() {}};'],
    [
      "keyword method and accessor names",
      "const o = {¦class() {}, get default() { return 1; }};",
      'const o = {¦"class"() {}, get "default"() { return 1; }};',
    ],
    [
      "an accessor",
      "const o = {¦get x() { return 1; }, set x(v) {}};",
      'const o = {¦get "x"() { return 1; }, set "x"(v) {}};',
    ],
    [
      "async and generator methods",
      "const o = {¦async f() {}, *g() {}, async *h() {}};",
      'const o = {¦async "f"() {}, *"g"() {}, async *"h"() {}};',
    ],
    [
      "a method named get or async",
      "const o = {¦get() {}, async() {}, get: 1, async: 2};",
      'const o = {¦"get"() {}, "async"() {}, "get": 1, "async": 2};',
    ],
    ["a parenthesized object", "const o = ({¦foo: 1});", 'const o = ({¦"foo": 1});'],
    ["a JSX attribute object", "const el = <A v={{¦foo: 1}} />;", 'const el = <A v={{¦"foo": 1}} />;'],
    ["a nested object", "const o = {¦a: {b: 1}};", 'const o = {¦"a": {"b": 1}};'],
    [
      "nested objects in arrays",
      "const o = {¦a: [{b: 1}, 2, {c: {d: 3}}]};",
      'const o = {¦"a": [{"b": 1}, 2, {"c": {"d": 3}}]};',
    ],
    ["nested arrays", "const o = {¦a: [[{b: 1}]]};", 'const o = {¦"a": [[{"b": 1}]]};'],
    ["mixed quoted and shorthand properties", 'const o = {¦a: 1, "b": 2, c};', 'const o = {¦"a": 1, "b": 2, c};'],
    ["a spread next to a property", "const o = {¦...s, a: 1};", 'const o = {¦...s, "a": 1};'],
    ["a shorthand next to a property", "const o = {¦foo, bar: 1};", 'const o = {¦foo, "bar": 1};'],
    ["a trailing comma", "const o = {¦foo: 1,};", 'const o = {¦"foo": 1,};'],
    [
      "comments around keys",
      "const o = {¦foo /* why */: 1, /* d */ bar: 2};",
      'const o = {¦"foo" /* why */: 1, /* d */ "bar": 2};',
    ],
    ["a multi-line object", "const o = {¦  a: 1,\n  b: 2,\n};", 'const o = {¦  "a": 1,\n  "b": 2,\n};'],
  ])("quotes %s", (_, code, expected) => {
    expect(quote(code)).toBe(expected);
  });

  it.each([
    [
      "nested arrow and call values",
      "const o = {¦a: f({b: 1}), c: () => ({d: 2})};",
      'const o = {¦"a": f({b: 1}), "c": () => ({d: 2})};',
    ],
    [
      "a parenthesized or cast object value",
      "const o = {¦a: ({b: 1}) as const};",
      'const o = {¦"a": ({b: 1}) as const};',
    ],
  ])("does not recurse into %s", (_, code, expected) => {
    expect(quote(code)).toBe(expected);
  });

  it("does not quote inside a method body", () => {
    expect(quote("const o = {¦m() { return {x: 1}; }};")).toBe('const o = {¦"m"() { return {x: 1}; }};');
  });

  it.each([
    ["just after {", "const o = {¦foo: 1, bar: 2};", 'const o = {¦"foo": 1, "bar": 2};'],
    ["after a comma", "const o = {foo: 1, ¦bar: 2};", 'const o = {"foo": 1, ¦"bar": 2};'],
    ["after a trailing comma", "const o = {foo: 1, ¦};", 'const o = {"foo": 1, ¦};'],
    ["before }", "const o = {foo: 1¦};", 'const o = {"foo": 1¦};'],
    ["inside a key", "const o = {f¦oo: 1};", 'const o = {"f¦oo": 1};'],
    ["after a key", "const o = {foo¦: 1};", 'const o = {"foo"¦: 1};'],
    ["inside a nested object", "const o = {a: {¦b: 1}, c: 2};", 'const o = {a: {¦"b": 1}, c: 2};'],
    ["after a nested object", "const o = {a: {b: 1}¦};", 'const o = {"a": {"b": 1}¦};'],
    ["inside an array value", "const o = {a: [1¦, 2]};", 'const o = {"a": [1¦, 2]};'],
  ])("is offered with the caret %s", (_, code, expected) => {
    expect(quote(code)).toBe(expected);
  });

  it("maps the caret through several nested quotes", () => {
    expect(quote("const o = {a: {b: 1}¦, c: 2};")).toBe('const o = {"a": {"b": 1}¦, "c": 2};');
  });

  it.each([
    ["a spread", "const o = {¦...s};"],
    ["a computed key", "const o = {¦[k]: 1};"],
    ["a computed string key", 'const o = {¦["foo"]: 1};'],
    ["numeric keys", "const o = {¦1: 1, 0x10: 2};"],
    ["shorthand properties", "const o = {¦foo, bar};"],
    ["string keys", "const o = {¦\"foo\": 1, 'bar': 2};"],
    ["a destructuring pattern", "const {¦foo: bar} = o;"],
    ["a destructured parameter", "function f({¦foo: bar}) {}"],
    ["a TS type literal", "type T = {¦foo: number};"],
    ["a TS interface", "interface I { ¦foo: number }"],
    ["a class field", "class C { ¦foo = 1; }"],
    ["a JSX attribute", "const el = <A ¦foo={1} />;"],
    ["an incomplete object", "const o = {¦foo: 1, bar: };"],
    ["an empty object", "const o = {¦};"],
    ["a caret before the object", "const o ¦= {foo: 1};"],
    ["a caret after the object", "const o = {foo: 1}¦;"],
    ["a caret in a comment", "const o = {a: 1, /* ¦c */ b: 2};"],
    ["a caret at the end of a line comment", "const o = {a: 1, // c¦\n b: 2};"],
  ])("isn't offered for %s", (_, code) => {
    expect(quote(code)).toBeNull();
  });
});

describe("Unquote property names", () => {
  it.each([
    ["double-quoted names", 'const o = {¦"foo": 1, "bar": 2};', "const o = {¦foo: 1, bar: 2};"],
    ["a single-quoted name", "const o = {¦'foo': 1};", "const o = {¦foo: 1};"],
    [
      "reserved words",
      'const o = {¦"class": 1, "as": 2, "default": 3, "null": 4, "true": 5};',
      "const o = {¦class: 1, as: 2, default: 3, null: 4, true: 5};",
    ],
    [
      "contextual keywords",
      'const o = {¦"get": 1, "set": 2, "async": 3, "get"() {}};',
      "const o = {¦get: 1, set: 2, async: 3, get() {}};",
    ],
    [
      "methods, accessors, async and generators",
      'const o = {¦"m"() {}, get "x"() { return 1; }, set "y"(v) {}, async "f"() {}, *"g"() {}, async *"h"() {}};',
      "const o = {¦m() {}, get x() { return 1; }, set y(v) {}, async f() {}, *g() {}, async *h() {}};",
    ],
    [
      "an accessor named get",
      'const o = {¦get "get"() { return 1; }, set "set"(v) {}};',
      "const o = {¦get get() { return 1; }, set set(v) {}};",
    ],
    ["a generic TS method", String.raw`const o = {¦"m"<T>() { return x; }};`, "const o = {¦m<T>() { return x; }};"],
    [
      "keyword method names",
      'const o = {¦"class"() {}, get "if"() { return 1; }};',
      "const o = {¦class() {}, get if() { return 1; }};",
    ],
    ["__proto__", 'const o = {¦"__proto__": x};', "const o = {¦__proto__: x};"],
    [
      "nested objects and arrays",
      'const o = {¦"a": {"b": 1}, "c": [{"d": 2}]};',
      "const o = {¦a: {b: 1}, c: [{d: 2}]};",
    ],
    [
      "mixed quoted, unquoted and unquotable keys",
      'const o = {¦"foo": 1, bar: 2, "a b": 3};',
      'const o = {¦foo: 1, bar: 2, "a b": 3};',
    ],
    ["a TS as expression", 'const o = {¦"foo": 1} as const;', "const o = {¦foo: 1} as const;"],
    [
      "comments around keys",
      'const o = {¦"foo" /* c */: 1, /* d */ "bar": 2};',
      "const o = {¦foo /* c */: 1, /* d */ bar: 2};",
    ],
    ["a quoted key after a comment", 'const o = {a: 1, // c\n ¦"b": 2};', "const o = {a: 1, // c\n ¦b: 2};"],
    [
      "unicode names",
      'const o = {¦"café": 1, "变量": 2, "$el": 3, "_x": 4};',
      "const o = {¦café: 1, 变量: 2, $el: 3, _x: 4};",
    ],
    [String.raw`a \uXXXX escape`, String.raw`const o = {¦"\u0041": 1};`, "const o = {¦A: 1};"],
    [String.raw`a \xXX escape`, String.raw`const o = {¦"\x42": 1};`, "const o = {¦B: 1};"],
    [String.raw`a \u{...} escape`, String.raw`const o = {¦"\u{63}d": 1};`, "const o = {¦cd: 1};"],
    [String.raw`a unicode escape in a longer name`, String.raw`const o = {¦"caf\u00e9": 1};`, "const o = {¦café: 1};"],
    [String.raw`escapes for $ and _`, String.raw`const o = {¦"\u0024": 1, "\u005F": 2};`, "const o = {¦$: 1, _: 2};"],
    [String.raw`a non-escape character`, String.raw`const o = {¦"\q": 1};`, "const o = {¦q: 1};"],
    [String.raw`a ZWNJ in a name`, String.raw`const o = {¦"a\u200Cb": 1};`, "const o = {¦a\u200Cb: 1};"],
  ])("unquotes %s", (_, code, expected) => {
    expect(unquote(code)).toBe(expected);
  });

  it.each([
    ["just after {", 'const o = {¦"foo": 1, "bar": 2};', "const o = {¦foo: 1, bar: 2};"],
    ["after a comma", 'const o = {"foo": 1, ¦"bar": 2};', "const o = {foo: 1, ¦bar: 2};"],
    ["inside a key", 'const o = {"f¦oo": 1};', "const o = {f¦oo: 1};"],
  ])("is offered with the caret %s", (_, code, expected) => {
    expect(unquote(code)).toBe(expected);
  });

  it.each([
    ["a space", 'const o = {¦"a b": 1};'],
    ["a digit first", 'const o = {¦"1": 1, "1a": 2, "1e2": 3};'],
    ["an empty string", 'const o = {¦"": 1};'],
    ["punctuation", 'const o = {¦"a-b": 1};'],
    [String.raw`an escaped newline`, String.raw`const o = {¦"\n": 1};`],
    [String.raw`an escaped digit`, String.raw`const o = {¦"\u0030": 1};`],
    [String.raw`an escaped space`, String.raw`const o = {¦"a\u0020b": 1};`],
    [String.raw`an emoji escape`, String.raw`const o = {¦"\uD83D\uDE00": 1};`],
    ["a computed string key", 'const o = {¦["foo"]: 1};'],
    ["a computed string method", 'const o = {¦["foo"]() {}};'],
    ["a numeric key", "const o = {¦1: 1};"],
    ["a spread", "const o = {¦...s};"],
    ["a shorthand property", "const o = {¦foo};"],
    ["a destructuring pattern", 'const {¦"foo": bar} = o;'],
    ["a destructured parameter", 'function f({¦"foo": bar}) {}'],
    ["a TS type literal", 'type T = {¦"foo": number};'],
    ["a TS interface", 'interface I { ¦"foo": number }'],
    ["an incomplete object", 'const o = {¦"foo": 1, bar: };'],
    ["a caret in a comment", 'const o = {a: 1, /* ¦c */ "b": 2};'],
  ])("isn't offered for %s", (_, code) => {
    expect(unquote(code)).toBeNull();
  });

  it("skips a string with a line continuation", () => {
    expect(unquote('const o = {¦"foo": 1, "a\\\nb": 2};')).toBe('const o = {¦foo: 1, "a\\\nb": 2};');
  });

  it("unquotes the other properties when one cannot be unquoted", () => {
    expect(unquote('const o = {¦"a b": 1, "c": 2};')).toBe('const o = {¦"a b": 1, c: 2};');
  });
});

describe("both intentions", () => {
  it("offers both plain intentions with their labels and ids", () => {
    const view = mount('const o = {¦foo: 1, "bar": 2};');
    expect(quotePropertyNamesIntentions(view).map(({ id, label }) => [id, label])).toEqual([
      [QUOTE, QUOTE_LABEL],
      [UNQUOTE, UNQUOTE_LABEL],
    ]);
    const [quoteAction, unquoteAction, ...rest] = actionsOf(view);
    expect(rest).toEqual([]);
    expect(quoteAction).toMatchObject({ id: QUOTE, label: QUOTE_LABEL, icon: "bulb" });
    expect(unquoteAction).toMatchObject({ id: UNQUOTE, label: UNQUOTE_LABEL, icon: "bulb" });
    expect(quoteAction?.quickFix).toBeUndefined();
    expect(unquoteAction?.quickFix).toBeUndefined();
  });

  it("is registered in the JavaScript semantics", () => {
    const view = mount('const o = {¦foo: 1, "bar": 2};');
    const ids = (languageSemantics("typescript")?.intentions?.(view) ?? []).map((i) => i.id);
    expect(ids).toContain(QUOTE);
    expect(ids).toContain(UNQUOTE);
  });

  it("is not offered in a read-only editor or file or with a selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(actionsOf(mount('const o = {¦foo: 1, "bar": 2};', options))).toEqual([]);
    }
    expect(actionsOf(mount('const o = {¦foo: 1, "bar": 2¦};'))).toEqual([]);
    expect(actionsOf(mount("const o = {¦foo¦: 1};"))).toEqual([]);
  });

  it("re-evaluates at the caret when it runs", () => {
    const view = mount("const o = {¦foo: 1};");
    const [action] = actionsOf(view);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n// note" } });
    void action!.run();
    expect(view.state.doc.toString()).toBe('const o = {"foo": 1};\n// note');
  });

  it("does nothing when the object literal is gone by the time it runs", () => {
    const view = mount("const o = {¦foo: 1};");
    const [action] = actionsOf(view);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action!.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});
