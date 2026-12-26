import "./index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { languageSemantics } from "../index";
import {
  type StopScope,
  phpUnnecessaryStopStatementExtension,
  phpUnnecessaryStopStatementFixes,
  phpUnnecessaryStopStatementIntentions,
  unnecessaryStopStatements,
} from "./unnecessaryStopStatement";

const PATH = "/p/a.php";
const LIBRARY_PATH = "/p/node_modules/pkg/a.php";
const PREFIX = "<?php ";
const FUNCTION_MESSAGE = "'return' is unnecessary because it is the last statement in the function";
const METHOD_MESSAGE = "'return' is unnecessary because it is the last statement in the method";
const LOOP_MESSAGE = "'continue' is unnecessary because it is the last statement in the loop";
const LABEL = "Remove";
const INTENTION_ID = "php.removeUnnecessaryStopStatement";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const views: EditorView[] = [];

/** Turns the inspection on or off (or changes its level) in the default profile. */
function setEnabled(enabled: boolean) {
  const profile = { [PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION]: { enabled } };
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

interface StateOptions {
  eol?: string;
}

function stateOf(body: string, options: StateOptions = {}) {
  return completedSyntaxState(
    EditorState.create({
      doc: PREFIX + body,
      extensions: [support!, ...(options.eol ? [EditorState.lineSeparator.of(options.eol)] : [])],
    }),
  );
}

function findingsOf(body: string, options: StateOptions = {}) {
  return unnecessaryStopStatements(stateOf(body, options));
}

/** The body after applying its only finding's fix. */
function removed(body: string, options: StateOptions = {}): string {
  const state = stateOf(body, options);
  const all = unnecessaryStopStatements(state);
  expect(all).toHaveLength(1);
  const doc = state.update({ changes: all[0]!.change }).state.sliceDoc();
  return doc.slice(PREFIX.length);
}

interface MountOptions extends StateOptions {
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
        ...(options.plugin ? [phpUnnecessaryStopStatementExtension()] : []),
        ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
        ...(options.eol ? [EditorState.lineSeparator.of(options.eol)] : []),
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

describe("unnecessaryStopStatements", () => {
  it("reports a final return with its exact range, message and line-removing change", () => {
    const body = "function f() {\n  return;\n}\n";
    const from = PREFIX.length + body.indexOf("return;");
    const lineStart = PREFIX.length + body.indexOf("  return;");
    const nextLineStart = PREFIX.length + body.indexOf("}\n");
    expect(unnecessaryStopStatements(stateOf(body))).toEqual([
      {
        from,
        to: from + "return;".length,
        scope: "function",
        message: FUNCTION_MESSAGE,
        change: { from: lineStart, to: nextLineStart, insert: "" },
        caret: lineStart,
      },
    ]);
  });

  it("reports every function, method and loop stop in document order", () => {
    const body =
      "function f() { return; }\n" + "class A { public function m() { return; } }\n" + "while ($x) {\n  continue;\n}\n";
    const first = PREFIX.length + body.indexOf("return;");
    const second = PREFIX.length + body.indexOf("return;", body.indexOf("return;") + 1);
    const third = PREFIX.length + body.indexOf("continue;");
    expect(
      unnecessaryStopStatements(stateOf(body)).map((found) => [found.from, found.to, found.scope, found.message]),
    ).toEqual([
      [first, first + "return;".length, "function", FUNCTION_MESSAGE],
      [second, second + "return;".length, "method", METHOD_MESSAGE],
      [third, third + "continue;".length, "loop", LOOP_MESSAGE],
    ]);
  });

  const REPORTED: Array<[string, string, string, StopScope, string]> = [
    ["a one-line function", "function f() { return; }", "return;", "function", FUNCTION_MESSAGE],
    [
      "a function with attributes, a reference and a return type",
      "#[A]\nfunction &f(int $x): int\n{\n    return;\n}\n",
      "return;",
      "function",
      FUNCTION_MESSAGE,
    ],
    [
      "a nested named function",
      "function outer() {\n  function inner() {\n    return;\n  }\n}\n",
      "return;",
      "function",
      FUNCTION_MESSAGE,
    ],
    [
      "a function after other statements",
      "function f() {\n  work();\n  return;\n}\n",
      "return;",
      "function",
      FUNCTION_MESSAGE,
    ],
    ["a method", "class A { public function m(): void { return; } }", "return;", "method", METHOD_MESSAGE],
    ["a constructor", "class A { public function __construct() { return; } }", "return;", "method", METHOD_MESSAGE],
    ["a trait method", "trait T { public function m() { return; } }", "return;", "method", METHOD_MESSAGE],
    ["an enum method", "enum E { public function m() { return; } }", "return;", "method", METHOD_MESSAGE],
    [
      "an anonymous class method",
      "$a = new class { public function m() { return; } };",
      "return;",
      "method",
      METHOD_MESSAGE,
    ],
    [
      "a named function inside a method",
      "class A { public function m() { function g() { return; } } }",
      "return;",
      "function",
      FUNCTION_MESSAGE,
    ],
    ["a while loop", "while ($cond) { continue; }", "continue;", "loop", LOOP_MESSAGE],
    ["a for loop", "for ($i = 0; $i < 2; $i++) { continue; }", "continue;", "loop", LOOP_MESSAGE],
    ["a foreach loop", "foreach ($xs as $x) { continue; }", "continue;", "loop", LOOP_MESSAGE],
    ["a do-while loop", "do { continue; } while ($cond);", "continue;", "loop", LOOP_MESSAGE],
    ["an alternative while loop", "while ($cond): continue; endwhile;", "continue;", "loop", LOOP_MESSAGE],
    ["an alternative for loop", "for ($i = 0; $i < 2; $i++): continue; endfor;", "continue;", "loop", LOOP_MESSAGE],
    [
      "an alternative foreach loop",
      "foreach ($xs as $x):\n    continue;\nendforeach;\n",
      "continue;",
      "loop",
      LOOP_MESSAGE,
    ],
    [
      "a loop inside a function",
      "function f() {\n  while ($a) {\n    continue;\n  }\n}\n",
      "continue;",
      "loop",
      LOOP_MESSAGE,
    ],
    [
      "a return followed by a comment",
      "function f() {\n  return; // done\n}\n",
      "return;",
      "function",
      FUNCTION_MESSAGE,
    ],
    [
      "a return before a trailing comment line",
      "function f() {\n  return;\n  // done\n}\n",
      "return;",
      "function",
      FUNCTION_MESSAGE,
    ],
    [
      "a return after a comment line",
      "function f() {\n  // done\n  return;\n}\n",
      "return;",
      "function",
      FUNCTION_MESSAGE,
    ],
    [
      "a return with a comment before it on the same line",
      "function f() {\n  /* done */ return;\n}\n",
      "return;",
      "function",
      FUNCTION_MESSAGE,
    ],
    [
      "a continue followed by a block comment",
      "while ($a) {\n  continue;\n  /* done */\n}\n",
      "continue;",
      "loop",
      LOOP_MESSAGE,
    ],
    [
      "a return with spaces before the semicolon",
      "function f() { return ; }",
      "return ;",
      "function",
      FUNCTION_MESSAGE,
    ],
    ["case-insensitive keywords", "function f() { RETURN; }", "RETURN;", "function", FUNCTION_MESSAGE],
    ["a case-insensitive continue", "while ($a) { CONTINUE; }", "CONTINUE;", "loop", LOOP_MESSAGE],
  ];

  it.each(REPORTED)("reports %s with its range and message", (_, body, needle, scope, message) => {
    const all = findingsOf(body);
    expect(all).toHaveLength(1);
    const from = PREFIX.length + body.indexOf(needle);
    expect(all[0]).toMatchObject({ from, to: from + needle.length, scope, message });
  });

  it("uses PhpStorm's function, method and loop messages", () => {
    expect(findingsOf("function f() { return; }")[0]?.message).toBe(
      "'return' is unnecessary because it is the last statement in the function",
    );
    expect(findingsOf("class A { function m() { return; } }")[0]?.message).toBe(
      "'return' is unnecessary because it is the last statement in the method",
    );
    expect(findingsOf("while ($a) { continue; }")[0]?.message).toBe(
      "'continue' is unnecessary because it is the last statement in the loop",
    );
  });

  const LEFT_ALONE: Array<[string, string]> = [
    ["a return with a value", "function f() { return null; }"],
    ["a return with a variable", "function f() { return $x; }"],
    ["a return with a literal", "function f() { return 1; }"],
    ["a return followed by another statement", "function f() { return; echo 1; }"],
    ["a return followed by an assignment", "function f() { return; $x = 1; }"],
    ["a return followed by an empty statement", "function f() { return; ; }"],
    ["a return in a braced if block", "function f() { if ($a) { return; } }"],
    ["a return in an else block", "function f() { if ($a) { work(); } else { return; } }"],
    ["a return in an alternative if block", "function f() { if ($a): return; endif; }"],
    ["a return in a switch case", "function f() { switch ($x) { case 1: return; } }"],
    ["a return in an alternative switch case", "function f() { switch ($x): case 1: return; endswitch; }"],
    ["a return in a try block", "function f() { try { return; } finally { } }"],
    ["a return in a catch block", "function f() { try { work(); } catch (Exception $e) { return; } }"],
    ["a return in a finally block", "function f() { try { work(); } finally { return; } }"],
    ["a return in a loop inside a function", "function f() { while ($a) { return; } }"],
    ["a return in a do block inside a function", "function f() { do { return; } while ($a); }"],
    ["a return in a closure", "$f = function () { return; };"],
    ["a return in a static closure with a return type", "$f = static function (): void { return; };"],
    ["a return in a nested closure", "function outer() { $f = function () { return; }; }"],
    ["a continue in an unbraced while", "while ($a) continue;"],
    ["a continue in an unbraced for", "for (;;) continue;"],
    ["a continue in an unbraced foreach", "foreach ($xs as $x) continue;"],
    ["a continue in an unbraced do-while", "do continue; while ($a);"],
    ["a continue in a switch case inside a loop", "while ($a) { switch ($b) { case 1: continue; } }"],
    ["a continue in a top-level switch case", "switch ($b) { case 1: continue; }"],
    ["a continue with a level", "while ($a) { continue 1; }"],
    ["a continue with a deeper level", "while ($a) { continue 2; }"],
    ["a continue outside a loop", "function f() { continue; }"],
    ["a continue in an if block inside a loop", "while ($a) { if ($b) { continue; } }"],
    ["a continue in an alternative if inside a loop", "while ($a): if ($b): continue; endif; endwhile;"],
    ["a return with a comment inside it", "function f() { return /* done */; }"],
    ["a continue with a comment inside it", "while ($a) { continue /* done */; }"],
    ["a continue followed by an empty statement", "while ($a) { continue; ; }"],
    ["a return in a broken block", "function f() { return;"],
    ["a return with a broken function header", "function f( { return; }"],
    ["a return after a broken statement", "function f() { $a = ; return; }"],
    ["a return before a broken statement", "function f() { return; $a = ; }"],
    ["a continue in a broken loop block", "while ($a) { continue;"],
    ["a continue in a broken alternative loop", "while ($a): continue;"],
    ["a continue in a do-while without a semicolon", "do { continue; } while ($a)"],
    ["a continue in a broken loop condition", "while ($a ==) { continue; }"],
    ["a continue after a broken statement", "while ($a) { $b = ; continue; }"],
    ["a return in an unbraced if", "function f() { if ($a) return; }"],
  ];

  it.each(LEFT_ALONE)("leaves %s alone", (_, body) => {
    expect(findingsOf(body)).toEqual([]);
  });
});

describe("the Remove quick fix edit", () => {
  const FIXED: Array<[string, string, string]> = [
    ["a multi-line function body", "function f() {\n  return;\n}\n", "function f() {\n}\n"],
    [
      "a method body",
      "class A {\n  public function m(): void {\n    return;\n  }\n}\n",
      "class A {\n  public function m(): void {\n  }\n}\n",
    ],
    ["a one-line function body", "function f() { return; }", "function f() { }"],
    ["a one-line body without spaces", "function f() {return;}", "function f() {}"],
    ["a one-line body with a space before the brace", "function f() {return; }", "function f() {}"],
    ["a one-line body with a space after the brace", "function f() { return;}", "function f() { }"],
    ["another statement before it on the same line", "function f() { x(); return; }", "function f() { x(); }"],
    [
      "a statement sharing a line with code before it",
      "function f() {\n  if ($a) { x(); } return;\n}\n",
      "function f() {\n  if ($a) { x(); }\n}\n",
    ],
    ["a comment after it on the same line", "function f() {\n  return; // done\n}\n", "function f() {\n  // done\n}\n"],
    [
      "a comment after it without a space",
      "function f() {\n  return;/* done */\n}\n",
      "function f() {\n  /* done */\n}\n",
    ],
    [
      "a comment before it on the same line",
      "function f() {\n  /* done */ return;\n}\n",
      "function f() {\n  /* done */\n}\n",
    ],
    ["a comment on both sides on one line", "function f() { /* done */ return; }", "function f() { /* done */ }"],
    [
      "a comment after it on the next line",
      "function f() {\n  return;\n  // done\n}\n",
      "function f() {\n  // done\n}\n",
    ],
    [
      "a comment before it on the previous line",
      "function f() {\n  // done\n  return;\n}\n",
      "function f() {\n  // done\n}\n",
    ],
    ["a loop body", "while ($cond) {\n    continue;\n}\n", "while ($cond) {\n}\n"],
    ["a do-while body", "do {\n    continue;\n} while ($cond);\n", "do {\n} while ($cond);\n"],
    [
      "an alternative loop body on its own line",
      "while ($cond):\n    continue;\nendwhile;\n",
      "while ($cond):\nendwhile;\n",
    ],
    ["an alternative loop body on one line", "while ($cond): continue; endwhile;", "while ($cond): endwhile;"],
    ["an alternative loop body without spaces", "while ($cond):continue;endwhile;", "while ($cond):endwhile;"],
    ["a return with spaces before the semicolon", "function f() { return ; }", "function f() { }"],
    ["a return spanning two lines on their own", "function f() {\n  return\n  ;\n}\n", "function f() {\n}\n"],
    ["a statement ending a line after code", "function f() {\n  x(); return;\n}\n", "function f() {\n  x();\n}\n"],
    [
      "a return with a comment after code on the same line",
      "function f() {\n  x(); return; // done\n}\n",
      "function f() {\n  x(); // done\n}\n",
    ],
    [
      "a continue with a comment on an alternative loop line",
      "while ($cond):\n  continue; // done\nendwhile;\n",
      "while ($cond):\n  // done\nendwhile;\n",
    ],
  ];

  it.each(FIXED)("removes %s", (_, body, expected) => {
    expect(removed(body)).toBe(expected);
  });

  it("keeps CRLF line endings when removing a line", () => {
    expect(removed("function f() {\r\n  return;\r\n}\r\n", { eol: "\r\n" })).toBe("function f() {\r\n}\r\n");
    expect(removed("function f() {\r\n  return; // done\r\n}\r\n", { eol: "\r\n" })).toBe(
      "function f() {\r\n  // done\r\n}\r\n",
    );
  });
});

describe("the Remove action", () => {
  it("is offered at the caret with its label, icon and quick-fix mark", () => {
    const view = mount("<?php function f() {\n  ¦return;\n}\n");
    const [action, ...rest] = phpUnnecessaryStopStatementIntentions(view);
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
    ["the return keyword", "<?php function f() { ¦return; }"],
    ["the semicolon", "<?php function f() { return¦; }"],
    ["the end of the statement", "<?php function f() { return;¦ }"],
    ["a continue keyword", "<?php while ($a) { ¦continue; }"],
    ["a return with spaces before the semicolon", "<?php function f() { ¦return ; }"],
  ])("is offered with the caret on %s", (_, marked) => {
    expect(phpUnnecessaryStopStatementIntentions(mount(marked))).toHaveLength(1);
  });

  it.each([
    ["away from a statement", "<?php function f() { return; }¦"],
    ["on a return with a value", "<?php function f() { ¦return null; }"],
    ["on a return that is not last", "<?php function f() { ¦return; echo 1; }"],
    ["on a closure return", "<?php $f = static function (): void { ¦return; };"],
    ["on an unbraced loop continue", "<?php while ($a) ¦continue;"],
    ["in a non-empty selection", "<?php function f() { ¦return;¦ }"],
  ])("is not offered %s", (_, marked) => {
    expect(phpUnnecessaryStopStatementIntentions(mount(marked))).toEqual([]);
  });

  it("is offered at the caret even while the inspection is off", () => {
    setEnabled(false);
    const view = mount("<?php function f() {\n  ¦return;\n}\n");
    expect(phpUnnecessaryStopStatementIntentions(view)).toHaveLength(1);
  });

  it("removes the statement when it runs and moves the caret to the removed line", () => {
    const view = mount("<?php function f() {\n  ¦return;\n}\n");
    const [action] = phpUnnecessaryStopStatementIntentions(view);
    void action!.run();
    expect(view.state.doc.toString()).toBe("<?php function f() {\n}\n");
    expect(view.state.selection.main.head).toBe(view.state.doc.toString().indexOf("}"));
  });

  it("revalidates at run time and does nothing when the finding is gone", () => {
    const view = mount("<?php function f() {\n  ¦return;\n}\n");
    const [action] = phpUnnecessaryStopStatementIntentions(view);
    const { from, to } = offsetsOf(view, "return;");
    view.dispatch({ changes: { from, to, insert: "" } });
    const before = view.state.doc.toString();
    void action!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount("<?php function f() { ¦return; } // end");
    const [action] = phpUnnecessaryStopStatementIntentions(view);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const before = view.state.doc.toString();
    void action!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("<?php function f() {\n  ¦return;\n}\n", options);
      const { from, to } = offsetsOf(view, "return;");
      expect(phpUnnecessaryStopStatementIntentions(view)).toEqual([]);
      expect(phpUnnecessaryStopStatementFixes(view, from, to)).toEqual([]);
    }
    expect(phpUnnecessaryStopStatementIntentions(mount("<?php function f() { ¦return;¦ }"))).toEqual([]);
  });

  it("fixes the statement of a diagnostic range", () => {
    const view = mount("<?php function f() {\n  return;\n}\n");
    const { from, to } = offsetsOf(view, "return;");
    const [fix, ...rest] = phpUnnecessaryStopStatementFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({ id: INTENTION_ID, label: LABEL, icon: "bulb", quickFix: true, emphasis: true });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("<?php function f() {\n}\n");
  });

  it("returns a fix for each statement in a wider range, and none for other code", () => {
    const view = mount("<?php function f() { return; }\nclass A { public function m() { return; } }\n");
    const first = offsetsOf(view, "return;");
    const second = offsetsOf(view, "return;", first.to);
    expect(phpUnnecessaryStopStatementFixes(view, first.from, second.to).map((fix) => fix.label)).toEqual([
      LABEL,
      LABEL,
    ]);
    const unrelated = offsetsOf(view, "function f");
    expect(phpUnnecessaryStopStatementFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("<?php function f() {\n  return;\n}\n");
    const { from, to } = offsetsOf(view, "return;");
    const [fix] = phpUnnecessaryStopStatementFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "// changed\n" } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("does nothing when the finding is gone at run time", () => {
    const view = mount("<?php function f() {\n  return;\n}\n");
    const { from, to } = offsetsOf(view, "return;");
    const [fix] = phpUnnecessaryStopStatementFixes(view, from, to);
    view.dispatch({ changes: { from, to, insert: "work();" } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });
});

describe("in the PHP semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("<?php function f() {\n  ¦return;\n}\n");
    const { from, to } = offsetsOf(view, "return;");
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
    const text =
      "<?php\nfunction f() {\n  return;\n}\n" +
      "class A {\n  public function m() {\n    return;\n  }\n}\n" +
      "while ($x) {\n  continue;\n}\n";
    const view = open(text);
    await settle();
    const doc = view.state.doc;
    const first = offsetsOf(view, "return;");
    const second = offsetsOf(view, "return;", first.to);
    const third = offsetsOf(view, "continue;");
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: offsetsToRange(doc, first.from, first.to),
        severity: "info",
        message: FUNCTION_MESSAGE,
        source: "PHP",
        code: PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION,
      },
      {
        range: offsetsToRange(doc, second.from, second.to),
        severity: "info",
        message: METHOD_MESSAGE,
        source: "PHP",
        code: PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION,
      },
      {
        range: offsetsToRange(doc, third.from, third.to),
        severity: "info",
        message: LOOP_MESSAGE,
        source: "PHP",
        code: PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION,
      },
    ]);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    open("<?php function f() {\n  return;\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("updates the diagnostics after an edit and clears a fixed one", async () => {
    const view = open(
      "<?php function f() {\n  return;\n}\n" + "class A {\n  public function m() {\n    return;\n  }\n}\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = offsetsOf(view, "return;");
    const [fix] = phpUnnecessaryStopStatementFixes(view, first.from, first.to);
    void fix!.run();
    expect(view.state.doc.toString()).toBe(
      "<?php function f() {\n}\n" + "class A {\n  public function m() {\n    return;\n  }\n}\n",
    );
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "return;"),
    ]);
  });

  it("computes positions from the document as it is when it runs", async () => {
    const view = open("<?php function f() {\n  return;\n}\n");
    view.dispatch({ changes: { from: "<?php\n".length, insert: "// note\n" } });
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "return;"),
    ]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("<?php function f() {\n  return;\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, "return;");
    expect(phpUnnecessaryStopStatementFixes(view, from, to)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(phpUnnecessaryStopStatementFixes(view, from, to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(phpUnnecessaryStopStatementFixes(view, from, to)).toHaveLength(1);
  });

  it("uses the profile's severity override", async () => {
    open("<?php function f() {\n  return;\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("info");
    const profile = { [PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION]: { severity: "error" } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    await settle();
    expect(diagnosticsFor(PATH).map((d) => d.severity)).toEqual(["error"]);
  });

  it.each([
    ["a read-only file", { readOnly: true }],
    ["a read-only editor", { stateReadOnly: true }],
  ])("still publishes diagnostics in %s but offers no fix", async (_, options) => {
    const view = open("<?php function f() {\n  return;\n}\n", options);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, "return;");
    expect(phpUnnecessaryStopStatementFixes(view, from, to)).toEqual([]);
    expect(phpUnnecessaryStopStatementIntentions(view)).toEqual([]);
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
    const view = open("<?php function f() {\n  return;\n}\n");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => [d.source, d.message])).toEqual([
      ["Other", "Other problem"],
      ["PHP", FUNCTION_MESSAGE],
    ]);
    const { from, to } = offsetsOf(view, "return;");
    view.dispatch({ changes: { from, to, insert: "work();" } });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([other]);
  });

  it("reports nothing in a library source", async () => {
    open("<?php function f() {\n  return;\n}\n", { path: LIBRARY_PATH });
    await settle();
    expect(diagnosticsFor(LIBRARY_PATH)).toEqual([]);
  });

  it("is installed by lspExtensions for PHP files only", () => {
    const ctx = (language: string) => ({ doc: 1, path: `/p/a.${language}`, language, uiMode: language }) as never;
    const php = lspExtensions(ctx("php"));
    // The unnecessary stop statement, traditional array literal and double quotes inspections are PHP-only.
    expect(php).toHaveLength(lspExtensions(ctx("plaintext")).length + 3);
  });
});
