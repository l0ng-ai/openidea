import "./index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { languageSemantics } from "../index";
import {
  arrayPushSingleElementExtension,
  arrayPushSingleElements,
  phpArrayPushSingleElementFixes,
  phpArrayPushSingleElementIntentions,
} from "./arrayPushSingleElement";

const PATH = "/p/a.php";
const LIBRARY_PATH = "/p/node_modules/pkg/a.php";
const PREFIX = "<?php ";
const MESSAGE = "Only one element in 'array_push'";
const LABEL = "Replace with array append";
const INTENTION_ID = "php.replaceWithArrayAppend";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const views: EditorView[] = [];

/** Turns the inspection on or off (or changes its level) in the default profile. */
function setEnabled(enabled: boolean) {
  const profile = { [PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION]: { enabled } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => setEnabled(true));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
  setFileDiagnostics(PATH, "other", []);
  setFileDiagnostics(LIBRARY_PATH, "other", []);
});

function stateOf(body: string) {
  return completedSyntaxState(
    EditorState.create({
      doc: PREFIX + body,
      extensions: [support!],
    }),
  );
}

function findingsOf(body: string) {
  return arrayPushSingleElements(stateOf(body));
}

/** The body after applying its only finding's fix. */
function appended(body: string): string {
  const state = stateOf(body);
  const all = arrayPushSingleElements(state);
  expect(all).toHaveLength(1);
  return state.update({ changes: all[0]!.change }).state.doc.toString().slice(PREFIX.length);
}

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  path?: string;
  plugin?: boolean;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, options: MountOptions = {}) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = {
    doc: 3,
    path: options.path ?? PATH,
    language: "php",
    uiMode: "php",
    readOnly: options.readOnly ?? false,
  };
  const anchor = parts[0]!.length;
  const state = completedSyntaxState(
    EditorState.create({
      doc: parts.join(""),
      selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
      extensions: [
        lspDoc.of(ctx),
        support!,
        ...(options.plugin ? [arrayPushSingleElementExtension()] : []),
        ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

function offsetsOf(view: EditorView, needle: string, start = 0) {
  const from = view.state.doc.toString().indexOf(needle, start);
  if (from < 0) throw new Error(`Missing ${needle}`);
  return { from, to: from + needle.length };
}

describe("arrayPushSingleElements", () => {
  it("reports a basic call with its exact range, message and rewrite", () => {
    const body = "array_push($a, $v);";
    const from = PREFIX.length + body.indexOf("array_push");
    const to = from + "array_push($a, $v)".length;
    const insert = "$a[] = $v";
    expect(arrayPushSingleElements(stateOf(body))).toEqual([
      {
        from,
        to,
        message: MESSAGE,
        change: { from, to, insert },
        caret: from + insert.length,
      },
    ]);
  });

  it("reports every call in document order", () => {
    const body = "array_push($a, $v);\narray_push($b['k'], $w);\n";
    const first = PREFIX.length + body.indexOf("array_push($a, $v)");
    const second = PREFIX.length + body.indexOf("array_push($b['k'], $w)");
    expect(arrayPushSingleElements(stateOf(body)).map((found) => [found.from, found.to])).toEqual([
      [first, first + "array_push($a, $v)".length],
      [second, second + "array_push($b['k'], $w)".length],
    ]);
  });

  const REPORTED: Array<[string, string, string]> = [
    ["a basic call", "array_push($a, $v);", "array_push($a, $v)"],
    ["a fully qualified call", "\\array_push($a, $v);", "\\array_push($a, $v)"],
    ["an uppercase call", "ARRAY_PUSH($a, $v);", "ARRAY_PUSH($a, $v)"],
    ["a mixed-case fully qualified call", "\\Array_Push($a, $v);", "\\Array_Push($a, $v)"],
    ["a property", "array_push($this->items, $v);", "array_push($this->items, $v)"],
    ["a property of a variable", "array_push($o->item, $v);", "array_push($o->item, $v)"],
    ["a chained property", "array_push($o->a->b, $v);", "array_push($o->a->b, $v)"],
    ["a static property", "array_push(self::$items, $v);", "array_push(self::$items, $v)"],
    ["a fully qualified class static property", "array_push(\\Foo::$items, $v);", "array_push(\\Foo::$items, $v)"],
    ["a subscript", "array_push($a['k'], $v);", "array_push($a['k'], $v)"],
    ["a nested subscript", "array_push($a[0]['x'], $v);", "array_push($a[0]['x'], $v)"],
    ["a subscript with an expression index", "array_push($a[$i + 1], $v);", "array_push($a[$i + 1], $v)"],
    ["a property subscript", "array_push($this->items[0], $v);", "array_push($this->items[0], $v)"],
    ["a static property subscript", "array_push(self::$items['k'], $v);", "array_push(self::$items['k'], $v)"],
    ["a trailing comma", "array_push($a, $v,);", "array_push($a, $v,)"],
    ["a multi-line call", "array_push(\n  $a,\n  $v\n);", "array_push(\n  $a,\n  $v\n)"],
    ["a call inside a function", "function f() {\n  array_push($a, $v);\n}\n", "array_push($a, $v)"],
    ["a call inside a block", "if ($x) { array_push($a, $v); }", "array_push($a, $v)"],
    ["a call with a value expression", "array_push($a, $b + 1);", "array_push($a, $b + 1)"],
    ["a call with a parenthesized value", "array_push($a, ($v));", "array_push($a, ($v))"],
    ["a call with a trailing comment", "array_push($a, $v); // done", "array_push($a, $v)"],
    ["a call with spaces before the semicolon", "array_push($a, $v) ;", "array_push($a, $v)"],
  ];

  it.each(REPORTED)("reports %s with its range and message", (_, body, needle) => {
    const all = findingsOf(body);
    expect(all).toHaveLength(1);
    const from = PREFIX.length + body.indexOf(needle);
    expect(all[0]).toMatchObject({ from, to: from + needle.length, message: MESSAGE });
  });

  it("uses PhpStorm's message", () => {
    expect(findingsOf("array_push($a, $v);")[0]?.message).toBe("Only one element in 'array_push'");
  });

  const LEFT_ALONE: Array<[string, string]> = [
    ["an assigned return value", "$n = array_push($a, $v);"],
    ["a return value in an if condition", "if (array_push($a, $v)) {}"],
    ["a returned return value", "function f() { return array_push($a, $v); }"],
    ["an echoed return value", "echo array_push($a, $v);"],
    ["a printed return value", "print array_push($a, $v);"],
    ["a return value in a comparison", "array_push($a, $v) > 0;"],
    ["a return value with a unary operator", "@array_push($a, $v);"],
    ["a parenthesized call", "(array_push($a, $v));"],
    ["a return value in a ternary", "$x = $c ? array_push($a, $v) : 0;"],
    ["a return value in a yield", "function g() { yield array_push($a, $v); }"],
    ["a value with 'and'", "array_push($a, $x and $y);"],
    ["a value with 'xor'", "array_push($a, $x XOR $y);"],
    ["more than one element", "array_push($a, $v, $w);"],
    ["no arguments", "array_push();"],
    ["only the array", "array_push($a);"],
    ["a spread value", "array_push($a, ...$v);"],
    ["a spread array", "array_push(...$a, $v);"],
    ["a first-class callable", "array_push(...);"],
    ["a named value", "array_push($a, value: $v);"],
    ["named arguments", "array_push(array: $a, value: $v);"],
    ["a namespaced call", "Foo\\array_push($a, $v);"],
    ["a fully qualified namespaced call", "\\Foo\\array_push($a, $v);"],
    ["a method call", "$o->array_push($a, $v);"],
    ["a nullsafe method call", "$o?->array_push($a, $v);"],
    ["a static call", "Foo::array_push($a, $v);"],
    ["a static call on self", "self::array_push($a, $v);"],
    ["a function call target", "array_push(foo(), $v);"],
    ["an array literal target", "array_push([1], $v);"],
    ["an empty array literal target", "array_push([], $v);"],
    ["a nullsafe property target", "array_push($a?->b, $v);"],
    ["a nullsafe property subscript target", "array_push($a?->b['k'], $v);"],
    ["a parenthesized target", "array_push(($a), $v);"],
    ["a class constant target", "array_push(Foo::BAR, $v);"],
    ["a new expression target", "array_push(new Foo(), $v);"],
    ["a numeric literal target", "array_push(1, $v);"],
    ["a string literal target", "array_push('a', $v);"],
    ["a variable variable target", "array_push($$a, $v);"],
    ["an empty subscript target", "array_push($a[], $v);"],
    ["a comment before the array", "array_push(/* a */ $a, $v);"],
    ["a comment before the value", "array_push($a, /* v */ $v);"],
    ["a comment after the value", "array_push($a, $v /* v */);"],
    ["a line comment after the value", "array_push($a, $v // v\n);"],
    ["a comment before the parentheses", "array_push /* c */ ($a, $v);"],
    ["a comment in the array target", "array_push($a[/* k */ 0], $v);"],
    ["a call missing the closing parenthesis", "array_push($a, $v;"],
    ["a call without a semicolon", "array_push($a, $v)"],
    ["a call with an incomplete value", "array_push($a, );"],
    ["a call with a broken value", "array_push($a, $v + );"],
    ["a call with a broken target", "array_push($a[0, $v);"],
  ];

  it.each(LEFT_ALONE)("leaves %s alone", (_, body) => {
    expect(findingsOf(body)).toEqual([]);
  });
});

describe("the Replace with array append quick fix edit", () => {
  const FIXED: Array<[string, string, string]> = [
    ["a basic call", "array_push($a, $v);", "$a[] = $v;"],
    ["a fully qualified call", "\\array_push($a, $v);", "$a[] = $v;"],
    ["an uppercase call", "ARRAY_PUSH($a, $v);", "$a[] = $v;"],
    ["a property", "array_push($this->items, $v);", "$this->items[] = $v;"],
    ["a property of a variable", "array_push($o->item, $v);", "$o->item[] = $v;"],
    ["a chained property", "array_push($o->a->b, $v);", "$o->a->b[] = $v;"],
    ["a static property", "array_push(self::$items, $v);", "self::$items[] = $v;"],
    ["a subscript", "array_push($a['k'], $v);", "$a['k'][] = $v;"],
    ["a nested subscript", "array_push($a[0]['x'], $v);", "$a[0]['x'][] = $v;"],
    ["a subscript with an expression index", "array_push($a[$i + 1], $v);", "$a[$i + 1][] = $v;"],
    ["a property subscript", "array_push($this->items[0], $v);", "$this->items[0][] = $v;"],
    ["a value expression", "array_push($a, $b + 1);", "$a[] = $b + 1;"],
    ["a parenthesized value", "array_push($a, ($v));", "$a[] = ($v);"],
    ["a multi-line call", "array_push(\n  $a,\n  $v\n);", "$a[] = $v;"],
    ["a trailing comma", "array_push($a, $v,);", "$a[] = $v;"],
    ["a call with spaces before the semicolon", "array_push($a, $v) ;", "$a[] = $v ;"],
    ["a call inside a block", "if ($x) { array_push($a, $v); }", "if ($x) { $a[] = $v; }"],
    ["a call with a trailing comment", "array_push($a, $v); // done", "$a[] = $v; // done"],
  ];

  it.each(FIXED)("rewrites %s", (_, body, expected) => {
    expect(appended(body)).toBe(expected);
  });
});

describe("the Replace with array append action", () => {
  it("is offered at the caret with its label, icon and quick-fix mark", () => {
    const view = mount("<?php array_push(¦$a, $v);");
    const [action, ...rest] = phpArrayPushSingleElementIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
  });

  it.each([
    ["the function name", "<?php array_¦push($a, $v);"],
    ["the array argument", "<?php array_push(¦$a, $v);"],
    ["the value argument", "<?php array_push($a, ¦$v);"],
    ["the closing parenthesis", "<?php array_push($a, $v)¦;"],
  ])("is offered with the caret on %s", (_, marked) => {
    expect(phpArrayPushSingleElementIntentions(mount(marked))).toHaveLength(1);
  });

  it.each([
    ["away from a call", "<?php array_push($a, $v);¦"],
    ["on a call whose return value is used", "<?php $n = array_push($a, ¦$v);"],
    ["on a call with two elements", "<?php array_push($a, ¦$v, $w);"],
    ["on a namespaced call", "<?php Foo\\array_push($a, ¦$v);"],
    ["on a method call", "<?php $o->array_push($a, ¦$v);"],
    ["in a non-empty selection", "<?php array_push($a, ¦$v¦);"],
  ])("is not offered %s", (_, marked) => {
    expect(phpArrayPushSingleElementIntentions(mount(marked))).toEqual([]);
  });

  it("is offered at the caret even while the inspection is off", () => {
    setEnabled(false);
    const view = mount("<?php array_push(¦$a, $v);");
    expect(phpArrayPushSingleElementIntentions(view)).toHaveLength(1);
  });

  it("rewrites the call when it runs and moves the caret to the end of the replacement", () => {
    const view = mount("<?php array_push(¦$a, $v);\n");
    const [action] = phpArrayPushSingleElementIntentions(view);
    void action!.run();
    expect(view.state.doc.toString()).toBe("<?php $a[] = $v;\n");
    expect(view.state.selection.main.head).toBe("<?php $a[] = $v".length);
  });

  it("revalidates at run time and does nothing when the finding is gone", () => {
    const view = mount("<?php array_push(¦$a, $v);");
    const [action] = phpArrayPushSingleElementIntentions(view);
    const { from, to } = offsetsOf(view, "array_push($a, $v)");
    view.dispatch({ changes: { from, to, insert: "array_push($a, $v, $w)" } });
    const before = view.state.doc.toString();
    void action!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount("<?php array_push(¦$a, $v); // end");
    const [action] = phpArrayPushSingleElementIntentions(view);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const before = view.state.doc.toString();
    void action!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("<?php array_push(¦$a, $v);", options);
      const { from, to } = offsetsOf(view, "array_push($a, $v)");
      expect(phpArrayPushSingleElementIntentions(view)).toEqual([]);
      expect(phpArrayPushSingleElementFixes(view, from, to)).toEqual([]);
    }
    expect(phpArrayPushSingleElementIntentions(mount("<?php array_push($a, ¦$v¦);"))).toEqual([]);
  });

  it("fixes the call of a diagnostic range", () => {
    const view = mount("<?php array_push($a, $v);\n");
    const { from, to } = offsetsOf(view, "array_push($a, $v)");
    const [fix, ...rest] = phpArrayPushSingleElementFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({ id: INTENTION_ID, label: LABEL, icon: "bulb", quickFix: true, emphasis: true });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("<?php $a[] = $v;\n");
  });

  it("returns a fix for each call in a wider range, by overlap, and none for other code", () => {
    const view = mount("<?php array_push($a, $v);\narray_push($b, $w);\n");
    const first = offsetsOf(view, "array_push($a, $v)");
    const second = offsetsOf(view, "array_push($b, $w)");
    const labelAt = (from: number, to: number) =>
      phpArrayPushSingleElementFixes(view, from, to).map((fix) => fix.label);
    expect(labelAt(first.from, second.to)).toEqual([LABEL, LABEL]);
    expect(labelAt(first.from, first.from + 4)).toEqual([LABEL]);
    const unrelated = offsetsOf(view, "<?php");
    expect(phpArrayPushSingleElementFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("<?php array_push($a, $v);\n");
    const { from, to } = offsetsOf(view, "array_push($a, $v)");
    const [fix] = phpArrayPushSingleElementFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "// changed\n" } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("does nothing when the finding is gone at run time", () => {
    const view = mount("<?php array_push($a, $v);\n");
    const { from, to } = offsetsOf(view, "array_push($a, $v)");
    const [fix] = phpArrayPushSingleElementFixes(view, from, to);
    view.dispatch({ changes: { from, to, insert: "work();" } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });
});

describe("in the PHP semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("<?php array_push($a, ¦$v);");
    const { from, to } = offsetsOf(view, "array_push($a, $v)");
    const semantics = languageSemantics("php")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, from, to).map((i) => i.id)).toEqual([INTENTION_ID]);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("publishes diagnostics after a pause with exact ranges, messages, source and code", async () => {
    const text = "<?php\narray_push($a, $v);\narray_push($this->items, $w,);\n";
    const view = open(text);
    await settle();
    const doc = view.state.doc;
    const first = offsetsOf(view, "array_push($a, $v)");
    const second = offsetsOf(view, "array_push($this->items, $w,)");
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: offsetsToRange(doc, first.from, first.to),
        severity: "info",
        message: MESSAGE,
        source: "PHP",
        code: PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION,
      },
      {
        range: offsetsToRange(doc, second.from, second.to),
        severity: "info",
        message: MESSAGE,
        source: "PHP",
        code: PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION,
      },
    ]);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    open("<?php array_push($a, $v);\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("updates the diagnostics after an edit and clears a fixed one", async () => {
    const view = open("<?php array_push($a, $v);\narray_push($b, $w);\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = offsetsOf(view, "array_push($a, $v)");
    const [fix] = phpArrayPushSingleElementFixes(view, first.from, first.to);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("<?php $a[] = $v;\narray_push($b, $w);\n");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "array_push($b, $w)"),
    ]);
  });

  it("computes positions from the document as it is when it runs", async () => {
    const view = open("<?php array_push($a, $v);\n");
    view.dispatch({ changes: { from: "<?php\n".length, insert: "// note\n" } });
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "array_push($a, $v)"),
    ]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("<?php array_push($a, $v);\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, "array_push($a, $v)");
    expect(phpArrayPushSingleElementFixes(view, from, to)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(phpArrayPushSingleElementFixes(view, from, to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(phpArrayPushSingleElementFixes(view, from, to)).toHaveLength(1);
  });

  it("uses the profile's severity override", async () => {
    open("<?php array_push($a, $v);\n");
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("info");
    const profile = { [PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION]: { severity: "error" } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    await settle();
    expect(diagnosticsFor(PATH).map((d) => d.severity)).toEqual(["error"]);
  });

  it.each([
    ["a read-only file", { readOnly: true }],
    ["a read-only editor", { stateReadOnly: true }],
  ])("still publishes diagnostics in %s but offers no fix", async (_, options) => {
    const view = open("<?php array_push(¦$a, $v);\n", options);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, "array_push($a, $v)");
    expect(phpArrayPushSingleElementFixes(view, from, to)).toEqual([]);
    expect(phpArrayPushSingleElementIntentions(view)).toEqual([]);
  });

  it("leaves other producers' diagnostics untouched", async () => {
    const other: Diagnostic = {
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 6 } },
      severity: "warning",
      message: "Other problem",
      source: "Other",
      code: "other-rule",
    };
    setFileDiagnostics(PATH, "other", [other]);
    const view = open("<?php array_push($a, $v);\n");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => [d.source, d.message])).toEqual([
      ["Other", "Other problem"],
      ["PHP", MESSAGE],
    ]);
    const { from, to } = offsetsOf(view, "array_push($a, $v)");
    view.dispatch({ changes: { from, to, insert: "work();" } });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([other]);
  });

  it("reports nothing in a library source", async () => {
    open("<?php array_push($a, $v);\n", { path: LIBRARY_PATH });
    await settle();
    expect(diagnosticsFor(LIBRARY_PATH)).toEqual([]);
  });

  it("is installed by lspExtensions for PHP files only", () => {
    const ctx = (language: string) => ({ doc: 1, path: `/p/a.${language}`, language, uiMode: language }) as never;
    const php = lspExtensions(ctx("php"));
    expect(php.length).toBeGreaterThan(lspExtensions(ctx("plaintext")).length);
  });
});
