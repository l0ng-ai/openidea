import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { JS_OPERATOR_ASSIGNMENT_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  operatorAssignmentExtension,
  operatorAssignmentFixes,
  operatorAssignmentIntentions,
  operatorAssignments,
} from "./operatorAssignment";

const INTENTION_ID = "javascript.replaceWithOperatorAssignment";
const MESSAGE = "Assignment can be replaced with operator assignment";
const PATH = "/p/a.ts";

const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");
await ensureLanguageSemantics("python");

/** Turns the inspection, off by default, on or off. */
function setEnabled(enabled: boolean) {
  const profile = { [JS_OPERATOR_ASSIGNMENT_INSPECTION]: { enabled } };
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
      ...(options.plugin ? [operatorAssignmentExtension()] : []),
      ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

/** The document after the operator assignment action at `¦`, or null when it isn't offered. */
function replace(marked: string, options?: MountOptions): string | null {
  const view = mount(marked, options);
  const action = operatorAssignmentIntentions(view)[0];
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

/** The rewritten code when `code` holds exactly one operator assignment, or null. */
function matched(code: string): string | null {
  const state = stateOf(code);
  const [found, ...rest] = operatorAssignments(state);
  if (!found || rest.length) return null;
  return state.update({ changes: found.change }).state.doc.toString();
}

describe("operatorAssignments", () => {
  it("finds assignments with their edits", () => {
    const doc = "x = x + 1;\nobj.count = obj.count * 2;\nz = y + z;\n";
    const second = doc.indexOf("obj.count = obj.count * 2");
    expect(operatorAssignments(stateOf(doc))).toEqual([
      {
        from: 0,
        to: 9,
        operator: "+",
        change: { from: 2, to: 8, insert: "+= " },
        caret: 4,
      },
      {
        from: second,
        to: second + "obj.count = obj.count * 2".length,
        operator: "*",
        change: { from: second + 10, to: second + 24, insert: "*= " },
        caret: second + 12,
      },
    ]);
  });

  it.each(["+", "-", "*", "/", "%", "**", "<<", ">>", ">>>", "&", "|", "^"])("rewrites x = x %s 1", (operator) => {
    expect(matched(`x = x ${operator} 1;`)).toBe(`x ${operator}= 1;`);
  });

  it.each([
    ["a variable", "x = x + 1;", "x += 1;"],
    ["a property", "obj.x = obj.x + 1;", "obj.x += 1;"],
    ["a nested property", "a.b.c = a.b.c - 1;", "a.b.c -= 1;"],
    ["this", "this.x = this.x * 2;", "this.x *= 2;"],
    [
      "a private field",
      "class A { #x = 0; m() { this.#x = this.#x + 1; } }",
      "class A { #x = 0; m() { this.#x += 1; } }",
    ],
    ["super", "class A extends B { m() { super.x = super.x + 1; } }", "class A extends B { m() { super.x += 1; } }"],
    ["a property with spaces", "obj . x = obj . x + 1;", "obj . x += 1;"],
  ])("rewrites %s", (_, code, expected) => {
    expect(matched(code)).toBe(expected);
  });

  it.each([
    ["parentheses around the right operand", "x = x + (y + z);", "x += (y + z);"],
    ["parentheses around a simple right operand", "x = x * (y);", "x *= (y);"],
    ["a call", "x = x + f(1);", "x += f(1);"],
    ["a unary operand", "x = x + -y;", "x += -y;"],
    ["a sequence", "x = x + (a, b);", "x += (a, b);"],
    ["a right-associative power", "x = x ** (y ** z);", "x **= (y ** z);"],
    ["another assignment", "x = x + (y = 1);", "x += (y = 1);"],
    ["an increment of another variable", "x = x + (y++);", "x += (y++);"],
    ["a member read", "x = x + x.y;", "x += x.y;"],
    ["a comment after the right operand", "x = x + 1 /* why */;", "x += 1 /* why */;"],
    ["no spaces", "x=x+y;", "x+=y;"],
    ["spaces before the operator", "x = x   + 1;", "x += 1;"],
    ["a line break after the operator", "x = x +\n  1;", "x +=\n  1;"],
    ["a parenthesized target on the right", "x = (x) + 1;", "x += 1;"],
    ["doubly parenthesized target on the right", "x = ((x)) + 1;", "x += 1;"],
    ["a parenthesized member on the right", "obj.x = (obj.x) + 1;", "obj.x += 1;"],
  ])("keeps %s", (_, code, expected) => {
    expect(matched(code)).toBe(expected);
  });

  it.each([
    ["the target on the right", "x = y + x;"],
    ["a comparison", "x = x < y;"],
    ["an equality", "x = x === y;"],
    ["an inequality", "x = x != y;"],
    ["in", "x = x in y;"],
    ["instanceof", "x = x instanceof y;"],
    ["logical and", "x = x && y;"],
    ["logical or", "x = x || y;"],
    ["nullish coalescing", "x = x ?? y;"],
    ["a compound assignment", "x += x + 1;"],
    ["a computed key", "a[i] = a[i] + 1;"],
    ["a call as target", "f().x = f().x + 1;"],
    ["an optional chain", "a?.b = a?.b + 1;"],
    ["a parenthesized target", "(x) = (x) + 1;"],
    ["a parenthesized RHS", "x = (x + y);"],
    ["a parenthesized base on the right", "obj.x = (obj).x + 1;"],
    ["a shorter left side", "x = x + y + z;"],
    ["a type assertion on the right left", "x = (x as number) + 1;"],
    ["a type assertion on the whole RHS", "x = x + 1 as number;"],
    ["a non-null assertion on the right left", "x = x! + 1;"],
    ["a non-null assertion on the target", "x! = x! + 1;"],
    ["a declaration", "let x = x + 1;"],
    ["a default parameter", "function f(x = x + 1) {}"],
    ["a destructuring default", "const {x = x + 1} = o;"],
    ["a class field", "class A { x = x + 1; }"],
    ["a destructuring target", "({x} = x + 1);"],
    ["a comment before the target", "x /* c */ = x + 1;"],
    ["a comment before the RHS", "x = /* c */ x + 1;"],
    ["a comment in the RHS", "x = x /* c */ + 1;"],
    ["a comment in the right operand", "x = x + /* c */ 1;"],
    ["a line comment in the assignment", "x = x + // c\n  1;"],
    ["RHS reassigns the target", "x = x + (x = 2);"],
    ["RHS compound-assigns the target", "x = x + (x += 2);"],
    ["RHS increments the target", "x = x + x++;"],
    ["RHS pre-increments the target", "x = x + ++x;"],
    ["RHS decrements the target", "x = x + --x;"],
    ["RHS deletes the target property", "obj.x = obj.x + delete obj.x;"],
    ["RHS reassigns the base", "obj.x = obj.x + (obj = other);"],
    ["RHS reassigns the member target", "obj.x = obj.x + (obj.x = 2);"],
    ["RHS updates the member target", "obj.x = obj.x + (obj.x++);"],
    ["RHS reassigns a base of a deep target", "a.b.c = a.b.c + (a.b = other);"],
    ["RHS reassigns the root of a deep target", "a.b.c = a.b.c + (a = other);"],
    ["RHS destructures the target", "x = x + ([x] = y);"],
    ["RHS assigns the target in a nested function", "x = x + (() => { x = 2; });"],
    ["a nested assignment", "x = y = x + 1;"],
    ["an incomplete RHS", "x = x +"],
    ["an incomplete assignment", "x ="],
  ])("doesn't match %s", (_, code) => {
    expect(matched(code)).toBeNull();
  });
});

describe("Replace '=' with operator assignment", () => {
  it("offers the action at the caret with its label, icon and no quick-fix mark", () => {
    const view = mount("x ¦= x + 1;");
    const [action, ...rest] = operatorAssignmentIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: INTENTION_ID,
      label: "Replace '=' with '+='",
      icon: "bulb",
    });
    expect(action?.quickFix).toBeUndefined();
  });

  it.each([
    ["the target", "¦x = x + 1;"],
    ["the equals sign", "x =¦ x + 1;"],
    ["the operator", "x = x +¦ 1;"],
    ["the right operand", "x = x + ¦1;"],
    ["the end", "x = x + 1¦;"],
  ])("is offered with the caret on %s", (_, code) => {
    expect(replace(code)).toBe("x += 1;");
  });

  it.each(["+", "-", "*", "/", "%", "**", "<<", ">>", ">>>", "&", "|", "^"])("labels and applies %s", (operator) => {
    const view = mount(`x ¦= x ${operator} 1;`);
    const action = operatorAssignmentIntentions(view)[0]!;
    expect(action.label).toBe(`Replace '=' with '${operator}='`);
    void action.run();
    expect(view.state.doc.toString()).toBe(`x ${operator}= 1;`);
  });

  it.each([
    ["a member target", "¦obj.x = obj.x + 1;", "obj.x += 1;"],
    ["a nested member target", "¦a.b.c = a.b.c * 2;", "a.b.c *= 2;"],
    ["this", "¦this.x = this.x + 1;", "this.x += 1;"],
    [
      "a private field",
      "class A { #x = 0; m() { ¦this.#x = this.#x + 1; } }",
      "class A { #x = 0; m() { this.#x += 1; } }",
    ],
    ["super", "class A extends B { m() { ¦super.x = super.x + 1; } }", "class A extends B { m() { super.x += 1; } }"],
    ["a line break after the operator", "¦x = x +\n  1;", "x +=\n  1;"],
    ["a parenthesized right operand", "¦x = x + (y + z);", "x += (y + z);"],
  ])("rewrites %s", (_, code, expected) => {
    expect(replace(code)).toBe(expected);
  });

  it("leaves the caret after the compound operator", () => {
    const view = mount("x ¦= x + 1;");
    void operatorAssignmentIntentions(view)[0]!.run();
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("x +=");
    expect(view.state.sliceDoc(head)).toBe(" 1;");
  });

  it("isn't offered away from an assignment or in a rejected form", () => {
    expect(replace("x = x + 1;¦")).toBeNull();
    expect(replace("¦let y = 0;")).toBeNull();
    expect(replace("¦x = y + x;")).toBeNull();
    expect(replace("x = x /* ¦c */ + 1;")).toBeNull();
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(operatorAssignmentIntentions(mount("x ¦= x + 1;", options))).toEqual([]);
    }
    expect(operatorAssignmentIntentions(mount("x = ¦x + 1¦;"))).toEqual([]);
    expect(operatorAssignmentIntentions(mount("x = x + 1¦;")).map((a) => a.label)).toEqual(["Replace '=' with '+='"]);
  });

  it("aborts when the document changed while the action waited", () => {
    const view = mount("x ¦= x + 1;");
    const action = operatorAssignmentIntentions(view)[0]!;
    view.dispatch({ changes: { from: 4, to: 5, insert: "y" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x = y + 1;");
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount("x ¦= x + 1;");
    const action = operatorAssignmentIntentions(view)[0]!;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x = x + 1;");
  });
});

describe("quick fixes", () => {
  it("fixes the assignment of a diagnostic range", () => {
    const view = mount("x = x + 1; y = y * 2;");
    const { from, to } = offsetsOf(view, "x = x + 1");
    const [fix, ...rest] = operatorAssignmentFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: "Replace '=' with '+='",
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("x += 1; y = y * 2;");
  });

  it("returns a fix for each assignment in a wider range, and none for other code", () => {
    const view = mount("x = x + 1; y = y * 2; z = a + z;");
    const start = offsetsOf(view, "x = x + 1").from;
    const end = offsetsOf(view, "y = y * 2").to;
    expect(operatorAssignmentFixes(view, start, end).map((f) => f.label)).toEqual([
      "Replace '=' with '+='",
      "Replace '=' with '*='",
    ]);
    const unrelated = offsetsOf(view, "z = a + z");
    expect(operatorAssignmentFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("x = x + 1;");
    const { from, to } = offsetsOf(view, "x = x + 1");
    const [fix] = operatorAssignmentFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("x = x + 1; // changed");
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("x = x + 1;", options);
      const { from, to } = offsetsOf(view, "x = x + 1");
      expect(operatorAssignmentFixes(view, from, to)).toEqual([]);
    }
  });
});

describe("in the JavaScript semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("¦x = x + 1;");
    const semantics = languageSemantics("typescript")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, 0, "x = x + 1".length).map((i) => i.id)).toEqual([INTENTION_ID]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount("¦x = x + 1;");
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, 0, "x = x + 1".length).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("reports operator assignments after a pause, and ignores other forms", async () => {
    const view = open("x = x + 1;\nobj.count = obj.count * 2;\nz = y + z;\nz = z && y;\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: needleRange(view, "x = x + 1"),
        severity: "warning",
        message: MESSAGE,
        source: "JavaScript and TypeScript",
        code: JS_OPERATOR_ASSIGNMENT_INSPECTION,
      },
      {
        range: needleRange(view, "obj.count = obj.count * 2"),
        severity: "warning",
        message: MESSAGE,
        source: "JavaScript and TypeScript",
        code: JS_OPERATOR_ASSIGNMENT_INSPECTION,
      },
    ]);
  });

  it("reports assignments in JSX expressions but not declarations", async () => {
    const view = open("const el = <A v={x = x + 1} />;\nlet y = y + 1;\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      expect.objectContaining({ range: needleRange(view, "x = x + 1"), severity: "warning" }),
    ]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open("x = x + 1;\nobj.y = obj.y * 2;\n");
    await settle();
    const doc = view.state.doc;
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(doc, d.range))).toEqual([
      { from: 0, to: 9 },
      { from: doc.toString().indexOf("obj.y = obj.y * 2"), to: doc.toString().indexOf("obj.y = obj.y * 2") + 17 },
    ]);
    const first = rangeToOffsets(doc, diagnosticsFor(PATH)[0]!.range);
    void operatorAssignmentFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe("x += 1;\nobj.y = obj.y * 2;\n");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "obj.y = obj.y * 2"),
    ]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("x = x + 1;\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const { from, to } = offsetsOf(view, "x = x + 1");
    expect(operatorAssignmentFixes(view, from, to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(operatorAssignmentFixes(view, from, to)).toHaveLength(1);
  });

  it("is off by default, while the intention is offered", async () => {
    useProject.setState({ settings: null });
    const view = open("¦x = x + 1;\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(operatorAssignmentIntentions(view)).toHaveLength(1);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/index.js";
    open("x = x + 1;\n", { path, languageId: "javascript", uiMode: "javascript" });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });
});

describe("in a Svelte component", () => {
  const SVELTE_PATH = "/p/a.svelte";
  const svelte: MountOptions = { language: svelteLanguage, path: SVELTE_PATH, languageId: "svelte", uiMode: "svelte" };

  it("rewrites operator assignments in the script and in template expressions", () => {
    expect(replace("<script>let x = 0; ¦x = x + 1;</script>", svelte)).toBe("<script>let x = 0; x += 1;</script>");
    expect(replace("<p>{ ¦x = x + 1 }</p>", svelte)).toBe("<p>{ x += 1 }</p>");
  });

  it("reports them in the script and in template expressions", async () => {
    vi.useFakeTimers();
    const view = mount("<p>{ x = x + 1 }</p>\n<script>let y = 0; y = y + 1;</script>\n", { ...svelte, plugin: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(diagnosticsFor(SVELTE_PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "x = x + 1"),
      offsetsOf(view, "y = y + 1"),
    ]);
  });
});
