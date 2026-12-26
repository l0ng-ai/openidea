import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { JS_ARROW_FUNCTION_BRACES_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  arrowFunctionBraces,
  arrowFunctionBracesExtension,
  arrowFunctionBracesFixes,
  arrowFunctionBracesIntentions,
} from "./arrowFunctionBraces";

const INTENTION_ID = "javascript.removeArrowFunctionBraces";
const LABEL = "Remove braces around arrow function body";
const MESSAGE = "Redundant braces around arrow function body";
const PATH = "/p/a.ts";

const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");
await ensureLanguageSemantics("python");

/** Turns the inspection, on by default, on or off. */
function setEnabled(enabled: boolean) {
  const profile = { [JS_ARROW_FUNCTION_BRACES_INSPECTION]: { enabled } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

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
      ...(options.plugin ? [arrowFunctionBracesExtension()] : []),
      ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

/** The document after the arrow function action at `¦`, or null when it isn't offered. */
function replace(marked: string, options?: MountOptions): string | null {
  const view = mount(marked, options);
  const action = arrowFunctionBracesIntentions(view)[0];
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

/** The rewritten code when `code` holds exactly one removable arrow body, or null. */
function matched(code: string): string | null {
  const state = stateOf(code);
  const [found, ...rest] = arrowFunctionBraces(state);
  if (!found || rest.length) return null;
  return state.update({ changes: found.change }).state.doc.toString();
}

describe("arrowFunctionBraces", () => {
  it("finds arrow functions with a single return and their edits", () => {
    const doc = "const f = (x) => { return x + 1; };\nconst g = y => {\n  return y;\n};\n";
    const first = doc.indexOf("(x) => { return x + 1; }");
    const second = doc.indexOf("y => {\n  return y;\n}");
    const secondBlock = doc.indexOf("{\n  return y;\n}", second);
    expect(arrowFunctionBraces(stateOf(doc))).toEqual([
      {
        from: first,
        to: first + "(x) => { return x + 1; }".length,
        change: { from: doc.indexOf("{", first), to: doc.indexOf("}", first) + 1, insert: "x + 1" },
        caret: doc.indexOf("{", first),
      },
      {
        from: second,
        to: second + "y => {\n  return y;\n}".length,
        change: { from: secondBlock, to: secondBlock + "{\n  return y;\n}".length, insert: "y" },
        caret: secondBlock,
      },
    ]);
  });

  it("finds both arrows when they are nested", () => {
    const doc = "const f = (x) => { return (y) => { return x + y; }; };";
    const found = arrowFunctionBraces(stateOf(doc));
    expect(found.map((arrow) => [arrow.from, arrow.to])).toEqual([
      [doc.indexOf("(x)"), doc.length - 1],
      [doc.indexOf("(y)"), doc.lastIndexOf("}; };") + 1],
    ]);
    expect(found.map((arrow) => arrow.change.insert)).toEqual(["(y) => { return x + y; }", "x + y"]);
  });

  it.each([
    ["a single parameter", "const f = x => { return y; };", "const f = x => y;"],
    ["parenthesized parameters", "const f = (x) => { return x + 1; };", "const f = (x) => x + 1;"],
    ["no parameters", "const f = () => { return 1; };", "const f = () => 1;"],
    ["async with parentheses", "const f = async (x) => { return x; };", "const f = async (x) => x;"],
    ["async with a single parameter", "const f = async x => { return x; };", "const f = async x => x;"],
    ["a multiline body", "const f = (x) => {\n  return x + 1;\n};", "const f = (x) => x + 1;"],
    ["no spaces", "const f = x=>{return y;};", "const f = x=>y;"],
    ["no trailing semicolon", "const f = (x) => { return x; }", "const f = (x) => x"],
    ["a property value", "const o = { f: (x) => { return x; } };", "const o = { f: (x) => x };"],
    ["a comment in the parameters", "const f = (x /* c */) => { return x; };", "const f = (x /* c */) => x;"],
    [
      "a TypeScript return annotation",
      "const f = (x: number): number => { return x + 1; };",
      "const f = (x: number): number => x + 1;",
    ],
    [
      "a TypeScript generic",
      "const f = <T extends unknown>(x: T) => { return x; };",
      "const f = <T extends unknown>(x: T) => x;",
    ],
    ["JSX", "const A = () => { return <div />; };", "const A = () => <div />;"],
  ])("rewrites %s", (_, code, expected) => {
    expect(matched(code)).toBe(expected);
  });

  it.each([
    ["an object literal", "const f = (x) => { return { x }; };", "const f = (x) => ({ x });"],
    ["an object literal with properties", "const f = (x) => { return { x: 1 }; };", "const f = (x) => ({ x: 1 });"],
    ["a member of an object literal", "const f = (x) => { return { x }.x; };", "const f = (x) => ({ x }.x);"],
    ["a TypeScript cast", "const f = (x) => { return { x } as T; };", "const f = (x) => ({ x } as T);"],
    ["a comma expression", "const f = (a, b) => { return a, b; };", "const f = (a, b) => (a, b);"],
    ["an await", "const f = async (x) => { return await x; };", "const f = async (x) => await x;"],
  ])("wraps %s in parentheses", (_, code, expected) => {
    expect(matched(code)).toBe(expected);
  });

  it.each([
    ["a conditional", "const f = (a) => { return a ? 1 : 2; };", "const f = (a) => a ? 1 : 2;"],
    ["an assignment", "const f = (a) => { return a = 1; };", "const f = (a) => a = 1;"],
    ["a binary expression", "const f = (a) => { return a + 1; };", "const f = (a) => a + 1;"],
    ["a call", "const f = (a) => { return f(a); };", "const f = (a) => f(a);"],
    ["an arrow", "const f = (x) => { return (y) => x + y; };", "const f = (x) => (y) => x + y;"],
    ["a parenthesized comma", "const f = (x) => { return (a, b); };", "const f = (x) => (a, b);"],
  ])("adds no parentheses around %s", (_, code, expected) => {
    expect(matched(code)).toBe(expected);
  });

  it.each([
    ["an expression body", "const f = (x) => x + 1;"],
    ["a call on the next line", "const f = () => { return a }\n(b)"],
    ["an array on the next line", "const f = () => { return a }\n\n[1].map(g)"],
    ["a template on the next line", "const f = () => { return a }\n`x`"],
    ["a function expression", "const f = function (x) { return x + 1; };"],
    ["a method", "class A { f(x) { return x; } }"],
    ["a block with a statement first", "const f = (x) => { foo(); return x; };"],
    ["a block with a statement after", "const f = (x) => { return x; foo(); };"],
    ["two return statements", "const f = (x) => { return x; return x; };"],
    ["an empty block", "const f = (x) => {};"],
    ["a bare return", "const f = (x) => { return; };"],
    ["a bare return without a semicolon", "const f = (x) => { return };"],
    ["a throw", "const f = (x) => { throw x; };"],
    ["use strict", 'const f = (x) => { "use strict"; return x; };'],
    ["another directive", 'const f = (x) => { "use asm"; return x; };'],
    ["a directive alone", 'const f = (x) => { "use strict"; };'],
    ["a block comment before return", "const f = (x) => { /* c */ return x; };"],
    ["a block comment after return", "const f = (x) => { return /* c */ x; };"],
    ["a block comment after the value", "const f = (x) => { return x /* c */; };"],
    ["a line comment inside the block", "const f = (x) => { return x; // c\n};"],
    ["a comment between => and {", "const f = (x) => /* c */ { return x; };"],
    ["a line comment between => and {", "const f = (x) => // c\n{ return x; };"],
    ["a broken expression", "const f = (x) => { return x(; };"],
    ["a broken parenthesis", "const f = (x) => { return (x; };"],
    ["an incomplete binary expression", "const f = (x) => { return x + ; };"],
  ])("doesn't match %s", (_, code) => {
    expect(matched(code)).toBeNull();
  });
});

describe("Remove braces around arrow function body", () => {
  it("offers the action at the caret with its label, icon and no quick-fix mark", () => {
    const view = mount("const f = (x) => { ¦return x + 1; };");
    const [action, ...rest] = arrowFunctionBracesIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
    });
    expect(action?.quickFix).toBeUndefined();
  });

  it.each([
    ["the parameter", "const f = ¦x => { return x + 1; };", "const f = x => x + 1;"],
    ["parenthesized parameters", "const f = ¦(x) => { return x + 1; };", "const f = (x) => x + 1;"],
    ["the arrow", "const f = (x) ¦=> { return x + 1; };", "const f = (x) => x + 1;"],
    ["the opening brace", "const f = (x) => ¦{ return x + 1; };", "const f = (x) => x + 1;"],
    ["the return keyword", "const f = (x) => { ¦return x + 1; };", "const f = (x) => x + 1;"],
    ["the expression", "const f = (x) => { return x + ¦1; };", "const f = (x) => x + 1;"],
    ["the closing brace", "const f = (x) => { return x + 1; ¦};", "const f = (x) => x + 1;"],
  ])("is offered with the caret on %s", (_, code, expected) => {
    expect(replace(code)).toBe(expected);
  });

  it.each([
    ["a single parameter", "const f = ¦x => { return y; };", "const f = x => y;"],
    ["parenthesized parameters", "const f = ¦(x) => { return x + 1; };", "const f = (x) => x + 1;"],
    ["async", "const f = ¦async (x) => { return x; };", "const f = async (x) => x;"],
    ["an object literal", "const f = ¦(x) => { return { x }; };", "const f = (x) => ({ x });"],
    ["a comma expression", "const f = ¦(a, b) => { return a, b; };", "const f = (a, b) => (a, b);"],
    ["a conditional", "const f = ¦(a) => { return a ? 1 : 2; };", "const f = (a) => a ? 1 : 2;"],
    ["an assignment", "const f = ¦(a) => { return a = 1; };", "const f = (a) => a = 1;"],
    ["a multiline body", "const f = ¦(x) => {\n  return x + 1;\n};", "const f = (x) => x + 1;"],
  ])("rewrites %s", (_, code, expected) => {
    expect(replace(code)).toBe(expected);
  });

  it("rewrites the innermost nested arrow at the caret", () => {
    expect(replace("const f = (x) => { return (y) => { return x + y; ¦}; };")).toBe(
      "const f = (x) => { return (y) => x + y; };",
    );
    expect(replace("const f = (x) => { ¦return (y) => { return x + y; }; };")).toBe(
      "const f = (x) => (y) => { return x + y; };",
    );
  });

  it("leaves the caret at the start of the expression", () => {
    const view = mount("const f = (x) => { ¦return x + 1; };");
    void arrowFunctionBracesIntentions(view)[0]!.run();
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("const f = (x) => ");
    expect(view.state.sliceDoc(head)).toBe("x + 1;");
  });

  it("isn't offered away from an arrow or in a rejected form", () => {
    expect(replace("const f = (x) => x + 1;¦")).toBeNull();
    expect(replace("¦const y = 1;")).toBeNull();
    expect(replace("const f = (x) => { foo(); return x; ¦};")).toBeNull();
    expect(replace("const f = (x) => { /* c */ ¦return x; };")).toBeNull();
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(arrowFunctionBracesIntentions(mount("const f = (x) => { ¦return x + 1; };", options))).toEqual([]);
    }
    expect(arrowFunctionBracesIntentions(mount("const f = (x) => { ¦return x + 1; ¦};"))).toEqual([]);
    expect(arrowFunctionBracesIntentions(mount("const f = (x) => { return x + 1; ¦};")).map((a) => a.label)).toEqual([
      LABEL,
    ]);
  });

  it("aborts when the arrow is gone by the time the action runs", () => {
    const view = mount("const f = (x) => { ¦return x + 1; };");
    const action = arrowFunctionBracesIntentions(view)[0]!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x();" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x();");
  });
});

describe("quick fixes", () => {
  it("fixes the arrow function of a diagnostic range", () => {
    const view = mount("const f = (x) => { return x + 1; };");
    const { from, to } = offsetsOf(view, "(x) => { return x + 1; }");
    const [fix, ...rest] = arrowFunctionBracesFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("const f = (x) => x + 1;");
  });

  it("returns a fix for each arrow in a wider range, and none for other code", () => {
    const view = mount("const f = (x) => { return x; }; const g = (y) => { return y; }; const h = (z) => z;");
    const start = offsetsOf(view, "(x) => { return x; }").from;
    const end = offsetsOf(view, "(y) => { return y; }").to;
    expect(arrowFunctionBracesFixes(view, start, end).map((f) => f.label)).toEqual([LABEL, LABEL]);
    const concise = offsetsOf(view, "(z) => z");
    expect(arrowFunctionBracesFixes(view, concise.from, concise.to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("const f = (x) => { return x + 1; };");
    const { from, to } = offsetsOf(view, "(x) => { return x + 1; }");
    const [fix] = arrowFunctionBracesFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("const f = (x) => { return x + 1; }; // changed");
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("const f = (x) => { return x + 1; };", options);
      const { from, to } = offsetsOf(view, "(x) => { return x + 1; }");
      expect(arrowFunctionBracesFixes(view, from, to)).toEqual([]);
    }
  });

  it("is not offered while the inspection is off, while the intention still is", () => {
    setEnabled(false);
    const view = mount("const f = (x) => { return x + 1; };");
    const { from, to } = offsetsOf(view, "(x) => { return x + 1; }");
    expect(arrowFunctionBracesFixes(view, from, to)).toEqual([]);
    expect(arrowFunctionBracesIntentions(mount("const f = (x) => { ¦return x + 1; };"))).toHaveLength(1);
  });
});

describe("in the JavaScript semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("const f = (x) => { ¦return x + 1; };");
    const text = view.state.doc.toString();
    const from = text.indexOf("(x) => { return x + 1; }");
    const to = from + "(x) => { return x + 1; }".length;
    const semantics = languageSemantics("typescript")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, from, to).map((i) => i.id)).toEqual([INTENTION_ID]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount("const f = (x) => { ¦return x + 1; };");
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, 0, view.state.doc.length).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("reports redundant braces after a pause, and ignores other forms", async () => {
    const view = open(
      "const f = (x) => { return x + 1; };\nconst g = (x) => x + 1;\nconst h = (x) => { foo(); return x; };\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: needleRange(view, "(x) => { return x + 1; }"),
        severity: "hint",
        message: MESSAGE,
        source: "JavaScript and TypeScript",
        code: JS_ARROW_FUNCTION_BRACES_INSPECTION,
      },
    ]);
  });

  it("reports arrow functions in JSX expressions", async () => {
    const view = open("const el = <A f={(x) => { return x + 1; }} />;\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      expect.objectContaining({ range: needleRange(view, "(x) => { return x + 1; }"), severity: "hint" }),
    ]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open("const f = (x) => { return x + 1; };\nconst g = (y) => { return y * 2; };\n");
    await settle();
    const doc = view.state.doc;
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(doc, d.range))).toEqual([
      offsetsOf(view, "(x) => { return x + 1; }"),
      offsetsOf(view, "(y) => { return y * 2; }"),
    ]);
    const first = rangeToOffsets(doc, diagnosticsFor(PATH)[0]!.range);
    void arrowFunctionBracesFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe("const f = (x) => x + 1;\nconst g = (y) => { return y * 2; };\n");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "(y) => { return y * 2; }"),
    ]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("const f = (x) => { return x + 1; };\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const { from, to } = offsetsOf(view, "(x) => { return x + 1; }");
    expect(arrowFunctionBracesFixes(view, from, to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(arrowFunctionBracesFixes(view, from, to)).toHaveLength(1);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    const view = open("const f = (x) => { return x + 1; };\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, "(x) => { return x + 1; }");
    expect(arrowFunctionBracesFixes(view, from, to)).toHaveLength(1);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/index.js";
    open("const f = (x) => { return x; };\n", { path, languageId: "javascript", uiMode: "javascript" });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });
});

describe("in a Svelte component", () => {
  const SVELTE_PATH = "/p/a.svelte";
  const svelte: MountOptions = { language: svelteLanguage, path: SVELTE_PATH, languageId: "svelte", uiMode: "svelte" };

  it("rewrites arrow functions in the script and in template expressions", () => {
    expect(replace("<script>const f = (x) => { ¦return x + 1; };</script>", svelte)).toBe(
      "<script>const f = (x) => x + 1;</script>",
    );
    expect(replace("<b on:click={() => { ¦return 1; }} />", svelte)).toBe("<b on:click={() => 1} />");
  });

  it("reports them in the script and in template expressions", async () => {
    vi.useFakeTimers();
    const view = mount("<b on:click={() => { return 1; }} />\n<script>const f = (x) => { return x + 1; };</script>\n", {
      ...svelte,
      plugin: true,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(diagnosticsFor(SVELTE_PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "() => { return 1; }"),
      offsetsOf(view, "(x) => { return x + 1; }"),
    ]);
  });
});
