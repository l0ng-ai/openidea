import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { JS_SHORTHAND_PROPERTY_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  shorthandProperties,
  shorthandPropertyExtension,
  shorthandPropertyFixes,
  shorthandPropertyIntentions,
} from "./shorthandProperty";

const REPLACE = "Replace with shorthand property";
const EXPAND = "Expand shorthand property";
const PATH = "/p/a.ts";

const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");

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
      ...(options.plugin ? [shorthandPropertyExtension()] : []),
      ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

/** The document after the action labelled `label` at `¦`, or null when it isn't offered. */
function run(label: string, marked: string, options?: MountOptions): string | null {
  const view = mount(marked, options);
  const action = shorthandPropertyIntentions(view).find((i) => i.label === label);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

const replace = (marked: string, options?: MountOptions) => run(REPLACE, marked, options);
const expand = (marked: string, options?: MountOptions) => run(EXPAND, marked, options);

const offsetsOf = (view: EditorView, needle: string) => {
  const from = view.state.doc.toString().indexOf(needle);
  return { from, to: from + needle.length };
};

const needleRange = (view: EditorView, needle: string) => {
  const { from, to } = offsetsOf(view, needle);
  return offsetsToRange(view.state.doc, from, to);
};

describe("Replace with shorthand property", () => {
  it.each([
    ["an object literal", "const o = {¦foo: foo};", "const o = {foo};"],
    ["another property", "const o = {foo: foo, ¦bar: bar};", "const o = {foo: foo, bar};"],
    ["a key with $", "const o = {¦$el: $el};", "const o = {$el};"],
    ["a nested object", "const o = {a: {¦detail: detail}};", "const o = {a: {detail}};"],
    ["an object in an array", "const xs = [{¦foo: foo}];", "const xs = [{foo}];"],
    ["an arrow's returned object", "const f = () => ({¦foo: foo});", "const f = () => ({foo});"],
    ["an exported object", "export default {¦foo: foo};", "export default {foo};"],
    ["a TS assertion", "const o = {¦foo: foo} as const;", "const o = {foo} as const;"],
    ["a TS generic function", "function f<T>(x: T) { return {¦x: x}; }", "function f<T>(x: T) { return {x}; }"],
    ["a trailing comment", "const o = {¦foo: foo /* why */};", "const o = {foo /* why */};"],
    ["a comment before the property", "const o = {/* why */ ¦foo: foo};", "const o = {/* why */ foo};"],
    ["plain destructuring", "const {¦foo: foo} = o;", "const {foo} = o;"],
    ["destructuring with a default", "const {¦foo: foo = 1} = o;", "const {foo = 1} = o;"],
    ["a destructured parameter", "function f({¦foo: foo}) {}", "function f({foo}) {}"],
    ["a destructuring assignment", "({¦foo: foo} = o);", "({foo} = o);"],
    ["a for-of binding", "for (const {¦foo: foo} of xs) {}", "for (const {foo} of xs) {}"],
    ["a nested pattern", "const {a: {¦foo: foo}} = o;", "const {a: {foo}} = o;"],
    ["a pattern with a rest", "const {¦foo: foo, ...rest} = o;", "const {foo, ...rest} = o;"],
    ["a typed pattern", "const {¦foo: foo}: T = o;", "const {foo}: T = o;"],
    ["a pattern named __proto__", "const {¦__proto__: __proto__} = o;", "const {__proto__} = o;"],
  ])("replaces %s", (_, code, expected) => {
    expect(replace(code)).toBe(expected);
  });

  it("offers the quick fix at the caret with its label, icon and emphasis", () => {
    const view = mount("const o = {¦foo: foo};");
    const [action, ...rest] = shorthandPropertyIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: "javascript.shorthandProperty",
      label: REPLACE,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
  });

  it("leaves the caret after the key", () => {
    const view = mount("const o = {f¦oo: foo};");
    void shorthandPropertyIntentions(view)[0]!.run();
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("const o = {foo");
    expect(view.state.sliceDoc(head)).toBe("};");
  });

  it("takes the whole selection when it is inside one property", () => {
    expect(replace("const o = {f¦oo: fo¦o};")).toBe("const o = {foo};");
    expect(replace("const o = {¦foo: foo¦, bar: bar};")).toBe("const o = {foo, bar: bar};");
    // A selection over several properties, or starting outside the property, is ambiguous.
    expect(replace("const o = {¦foo: foo, bar: bar¦};")).toBeNull();
    expect(replace("const o = ¦{foo: foo}¦;")).toBeNull();
  });

  it("aborts when the document changed while the action waited", () => {
    const view = mount("const o = {¦foo: foo};");
    const action = shorthandPropertyIntentions(view)[0]!;
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("const o = {foo: foo}; // changed");
  });
});

describe("Expand shorthand property", () => {
  it.each([
    ["an object shorthand", "const o = {¦foo};", "const o = {foo: foo};"],
    ["another shorthand", "const o = {foo, ¦bar};", "const o = {foo, bar: bar};"],
    ["a nested shorthand", "const o = {a: {¦foo}};", "const o = {a: {foo: foo}};"],
    ["a key with $", "const o = {¦$el};", "const o = {$el: $el};"],
    ["a trailing comment", "const o = {¦foo /* why */};", "const o = {foo: foo /* why */};"],
    ["plain destructuring", "const {¦foo} = o;", "const {foo: foo} = o;"],
    ["destructuring with a default", "const {¦foo = 1} = o;", "const {foo: foo = 1} = o;"],
    ["a destructured parameter", "function f({¦foo = 1}) {}", "function f({foo: foo = 1}) {}"],
    ["a for-of binding", "for (const {¦foo} of xs) {}", "for (const {foo: foo} of xs) {}"],
    ["a pattern named __proto__", "const {¦__proto__} = o;", "const {__proto__: __proto__} = o;"],
    ["a JSX object literal", "const el = <A bar={{¦baz}} />;", "const el = <A bar={{baz: baz}} />;"],
  ])("expands %s", (_, code, expected) => {
    expect(expand(code)).toBe(expected);
  });

  it("offers the action at the caret without being a quick fix", () => {
    const view = mount("const o = {¦foo};");
    const [action, ...rest] = shorthandPropertyIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: "javascript.expandShorthandProperty",
      label: EXPAND,
      icon: "bulb",
    });
    expect(action?.quickFix).toBeUndefined();
  });

  it("leaves the caret after the key", () => {
    const view = mount("const o = {f¦oo};");
    void shorthandPropertyIntentions(view)[0]!.run();
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("const o = {foo");
    expect(view.state.sliceDoc(head)).toBe(": foo};");
  });

  it("takes a selection inside one shorthand property", () => {
    expect(expand("const o = {f¦o¦o};")).toBe("const o = {foo: foo};");
    expect(expand("const o = {¦foo, bar¦};")).toBeNull();
  });
});

describe("neither action", () => {
  it.each([
    ["different names", "const o = {¦foo: bar};"],
    ["an aliased destructuring", "const {¦foo: bar} = o;"],
    ["a computed key", "const o = {¦[foo]: foo};"],
    ["a string key", 'const o = {¦"foo": foo};'],
    ["a method", "const o = {¦foo() {}};"],
    ["an async method", "const o = {¦async foo() {}};"],
    ["a generator", "const o = {¦*foo() {}};"],
    ["a getter", "const o = {¦get foo() { return 1; }};"],
    ["a setter", "const o = {¦set foo(v) {}};"],
    ["a spread", "const o = {¦...foo};"],
    ["a rest property", "const {¦...rest} = o;"],
    ["a parenthesized value", "const o = {¦foo: (foo)};"],
    ["a member value", "const o = {¦foo: obj.foo};"],
    ["an assignment in an object literal", "const o = {¦foo: foo = 1};"],
    ["a TS cast value", "const o = {¦foo: foo as T};"],
    ["a TS type property", "type A = { ¦foo: foo };"],
    ["a TS interface property", "interface A { ¦foo: foo }"],
    ["a JSX attribute", "const el = <A ¦foo={foo} />;"],
    ["__proto__ in an object literal", "const o = {¦__proto__: __proto__};"],
    ["shorthand __proto__ in an object literal", "const o = {¦__proto__};"],
    ["an import specifier", 'import { ¦foo as foo } from "m";'],
    ["an export specifier", "export { ¦foo as foo };"],
    ["a comment after the key", "const o = {¦foo /* why */: foo};"],
    ["a comment after the colon", "const o = {¦foo: /* why */ foo};"],
    ["a comment in a default", "const {¦foo: foo = /* why */ 1} = o;"],
    ["a comment in a shorthand default", "const {¦foo /* why */ = 1} = o;"],
    ["an incomplete object", "const o = {¦foo: foo"],
    ["an object with a broken sibling", "const o = {¦foo: foo, bar: };"],
    ["a broken pattern", "const {¦foo: foo = } = o;"],
  ])("isn't offered for %s", (_, code) => {
    expect(replace(code)).toBeNull();
    expect(expand(code)).toBeNull();
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(shorthandPropertyIntentions(mount("const o = {¦foo: foo};", options))).toEqual([]);
      expect(shorthandPropertyIntentions(mount("const o = {¦foo};", options))).toEqual([]);
    }
  });
});

describe("the braces of a JSX tag with type arguments", () => {
  it.each([
    "x = <T<A> a={¦a} />;",
    "x = <T<A> a={a} b={¦b} />;",
    "x = <T<A> a={¦a} b={b}>{c}</T>;",
    "x = <T<A> a={a}>{¦c}</T>;",
    "x = <T<A> a={a}>{¦b}{c}</T>;",
    "x = <T<A> a={a}>{b} {¦c}</T>;",
    "x = <T<A>>{¦b}</T>;",
    "x = <T.U<A, B>\n  a={(b) => b}\n  c-d={¦d}\n/>;",
    "function f() {\n  return (\n    <T<A>\n      a={false}\n      b={¦b}\n    />\n  );\n}\nconst c = <div />;",
    'x = (\n  <T<A | "b">\n    a={f("c")}\n    d={¦d}\n    e={g === "h" ? 1 : 2}\n  />\n);',
  ])("are not an object in %s", (code) => {
    expect(run(EXPAND, code)).toBeNull();
  });

  it("are told from an object that is assigned", () => {
    expect(run(EXPAND, "x = {¦a};")).toBe("x = {a: a};");
    expect(run(EXPAND, "a.b={¦c};")).toBe("a.b={c: c};");
    expect(run(EXPAND, "const x={¦a};")).toBe("const x={a: a};");
    expect(run(EXPAND, "x={¦a};")).toBe("x={a: a};");
    expect(run(EXPAND, "let b: A<B<C>>; x={¦a};")).toBe("let b: A<B<C>>; x={a: a};");
    expect(run(EXPAND, "x = <T<A> />;\nf = () => ({¦a});")).toBe("x = <T<A> />;\nf = () => ({a: a});");
    expect(run(EXPAND, "f(x={¦a});")).toBe("f(x={a: a});");
    expect(run(REPLACE, "x={¦a: a};")).toBe("x={a};");
    expect(run(EXPAND, "x = <T a={{¦b}} />;")).toBe("x = <T a={{b: b}} />;");
  });
});

describe("shorthandProperties", () => {
  it("finds longhand and shorthand properties with their edits", () => {
    const doc = "const o = {foo: foo, bar};\nconst {baz: baz = 1} = o;";
    const state = EditorState.create({ doc, extensions: [javascript({ typescript: true, jsx: true })] });
    ensureSyntaxTree(state, state.doc.length, 5000);
    const foo = doc.indexOf("foo: foo");
    const bar = doc.indexOf("bar");
    const baz = doc.indexOf("baz: baz = 1");
    expect(shorthandProperties(state.update({}).state)).toEqual([
      {
        kind: "longhand",
        from: foo,
        to: foo + 8,
        name: "foo",
        change: { from: foo + 3, to: foo + 8, insert: "" },
        caret: foo + 3,
      },
      {
        kind: "shorthand",
        from: bar,
        to: bar + 3,
        name: "bar",
        change: { from: bar, to: bar + 3, insert: "bar: bar" },
        caret: bar + 3,
      },
      {
        kind: "longhand",
        from: baz,
        to: baz + 12,
        name: "baz",
        change: { from: baz + 3, to: baz + 8, insert: "" },
        caret: baz + 3,
      },
    ]);
  });
});

describe("quick fixes", () => {
  it("fixes the longhand property of a diagnostic range", () => {
    const view = mount("const o = {foo: foo, bar: bar};");
    const { from, to } = offsetsOf(view, "foo: foo");
    const [fix, ...rest] = shorthandPropertyFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: "javascript.shorthandProperty",
      label: REPLACE,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("const o = {foo, bar: bar};");
  });

  it("returns a fix for each longhand property in a wider range, and none for shorthand", () => {
    const view = mount("const o = {foo: foo, bar: bar, baz};");
    const start = offsetsOf(view, "foo: foo").from;
    const end = offsetsOf(view, "baz").to;
    expect(shorthandPropertyFixes(view, start, end).map((f) => f.label)).toEqual([REPLACE, REPLACE]);
    const shorthand = offsetsOf(view, "baz");
    expect(shorthandPropertyFixes(view, shorthand.from, shorthand.to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("const o = {foo: foo};");
    const { from, to } = offsetsOf(view, "foo: foo");
    const [fix] = shorthandPropertyFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("const o = {foo: foo}; // changed");
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("const o = {foo: foo};", options);
      const { from, to } = offsetsOf(view, "foo: foo");
      expect(shorthandPropertyFixes(view, from, to)).toEqual([]);
    }
  });
});

describe("in the JavaScript semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("const o = {¦foo: foo};");
    const text = view.state.doc.toString();
    const from = text.indexOf("foo: foo");
    const semantics = languageSemantics("typescript")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain("javascript.shorthandProperty");
    expect(semantics.quickFixes!(view, from, from + "foo: foo".length).map((i) => i.id)).toEqual([
      "javascript.shorthandProperty",
    ]);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("reports longhand properties after a pause, and ignores shorthand ones", async () => {
    const view = open("const o = {foo: foo, bar};\nconst {baz: baz = 1} = o;\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: needleRange(view, "foo: foo"),
        severity: "hint",
        message: "Property can be replaced with shorthand",
        source: "JavaScript and TypeScript",
        code: JS_SHORTHAND_PROPERTY_INSPECTION,
      },
      {
        range: needleRange(view, "baz: baz = 1"),
        severity: "hint",
        message: "Property can be replaced with shorthand",
        source: "JavaScript and TypeScript",
        code: JS_SHORTHAND_PROPERTY_INSPECTION,
      },
    ]);
  });

  it("reports object literals in JSX but not JSX attributes or TypeScript types", async () => {
    const view = open("const el = <A foo={foo} bar={{baz: baz}} />;\ntype T = { qux: qux };\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      expect.objectContaining({ range: needleRange(view, "baz: baz"), severity: "hint" }),
    ]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open("const o = {foo: foo, bar: bar};\n");
    await settle();
    const doc = view.state.doc;
    const text = doc.toString();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(doc, d.range))).toEqual([
      { from: text.indexOf("foo: foo"), to: text.indexOf("foo: foo") + "foo: foo".length },
      { from: text.indexOf("bar: bar"), to: text.indexOf("bar: bar") + "bar: bar".length },
    ]);
    const first = rangeToOffsets(doc, diagnosticsFor(PATH)[0]!.range);
    void shorthandPropertyFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe("const o = {foo, bar: bar};\n");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      { from: view.state.doc.toString().indexOf("bar: bar"), to: view.state.doc.toString().indexOf("bar: bar") + 8 },
    ]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("const o = {foo: foo};\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const off = { [JS_SHORTHAND_PROPERTY_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const { from, to } = offsetsOf(view, "foo: foo");
    expect(shorthandPropertyFixes(view, from, to)).toEqual([]);
    useProject.setState({ settings: null });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(shorthandPropertyFixes(view, from, to)).toHaveLength(1);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/index.js";
    open("const o = {foo: foo};\n", { path, languageId: "javascript", uiMode: "javascript" });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });
});

describe("in a Svelte component", () => {
  const SVELTE_PATH = "/p/a.svelte";
  const svelte: MountOptions = { language: svelteLanguage, path: SVELTE_PATH, languageId: "svelte", uiMode: "svelte" };

  it("rewrites properties in the script and in template expressions", () => {
    expect(replace("<script>const o = {¦foo: foo};</script>", svelte)).toBe("<script>const o = {foo};</script>");
    expect(replace("<p>{ {¦foo: foo} }</p>", svelte)).toBe("<p>{ {foo} }</p>");
    expect(expand("<p>{ {¦foo} }</p>", svelte)).toBe("<p>{ {foo: foo} }</p>");
  });

  it("reports them in the script and in template expressions", async () => {
    vi.useFakeTimers();
    const view = mount("<p>{ {foo: foo} }</p>\n<script>const o = {bar: bar};</script>\n", { ...svelte, plugin: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(diagnosticsFor(SVELTE_PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "foo: foo"),
      offsetsOf(view, "bar: bar"),
    ]);
  });
});
