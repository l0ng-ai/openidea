import "./index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { languageSemantics } from "../index";
import {
  phpUnnecessaryElseBranchExtension,
  phpUnnecessaryElseBranchFixes,
  phpUnnecessaryElseBranchIntentions,
  unnecessaryElseBranchAt,
  unnecessaryElseBranches,
} from "./unnecessaryElseBranch";

const PATH = "/p/a.php";
const LIBRARY_PATH = "/p/node_modules/pkg/a.php";
const PREFIX = "<?php ";
const MESSAGE = "Unnecessary 'else'";
const LABEL = "Remove else";
const INTENTION_ID = "php.removeElse";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const views: EditorView[] = [];

/** Sets the inspection's entry in the default profile. */
function setEntry(entry: { enabled?: boolean; severity?: string }) {
  const profile = { [PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION]: entry };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

const setEnabled = (enabled: boolean) => setEntry({ enabled });
const setSeverity = (severity: string) => setEntry({ severity });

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
  return unnecessaryElseBranches(stateOf(body, options));
}

/** The body after applying its only finding's fix. */
function removed(body: string, options: StateOptions = {}): string {
  const state = stateOf(body, options);
  const all = unnecessaryElseBranches(state);
  expect(all).toHaveLength(1);
  const change = all[0]!.change;
  expect(change).toBeDefined();
  return state.update({ changes: change! }).state.sliceDoc().slice(PREFIX.length);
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
        ...(options.plugin ? [phpUnnecessaryElseBranchExtension()] : []),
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

function unmount(view: EditorView) {
  view.destroy();
  const at = views.indexOf(view);
  if (at >= 0) views.splice(at, 1);
}

describe("unnecessaryElseBranches", () => {
  it("reports a block if/else with its exact range, message and unwrap edit", () => {
    const body = "if ($a) { return 1; } else { return 2; }";
    const from = PREFIX.length + body.indexOf("else");
    const prevEnd = PREFIX.length + body.indexOf("}") + 1;
    const bodyEnd = PREFIX.length + body.length;
    expect(unnecessaryElseBranches(stateOf(body))).toEqual([
      {
        from,
        to: from + "else".length,
        message: MESSAGE,
        change: { from: prevEnd, to: bodyEnd, insert: " return 2;" },
        caret: prevEnd + 1,
      },
    ]);
  });

  it("reports every finding in document order", () => {
    const body = "if ($a) { return 1; } else { return 2; }\n" + "if ($b) { return 3; } else { return 4; }\n";
    const first = PREFIX.length + body.indexOf("else");
    const second = PREFIX.length + body.indexOf("else", body.indexOf("else") + 1);
    expect(unnecessaryElseBranches(stateOf(body)).map((found) => [found.from, found.to])).toEqual([
      [first, first + "else".length],
      [second, second + "else".length],
    ]);
  });

  it("finds the finding whose else keyword contains the caret", () => {
    const body = "if ($a) { return 1; } else { return 2; }";
    const state = stateOf(body);
    const at = PREFIX.length + body.indexOf("else");
    expect(unnecessaryElseBranchAt(state, at)?.from).toBe(at);
    expect(unnecessaryElseBranchAt(state, at + 4)?.from).toBe(at);
    expect(unnecessaryElseBranchAt(state, at - 1)).toBeNull();
    expect(unnecessaryElseBranchAt(state, at + 5)).toBeNull();
  });

  const REPORTED: Array<[string, string]> = [
    ["a block if and else", "if ($a) { return 1; } else { return 2; }"],
    ["single-statement branches", "if ($a) return 1; else return 2;"],
    ["throw statements", "if ($a) { throw new E(); } else { throw new F(); }"],
    ["a single throw statement", "if ($a) throw new E(); else return 1;"],
    ["a terminating last statement after other work", "if ($a) { work(); return 1; } else { work(); }"],
    [
      "an elseif chain whose every branch terminates",
      "if ($a) { return 1; } elseif ($b) { return 2; } else { return 3; }",
    ],
    ["an else block with several statements", "if ($a) { return 1; } else { a(); b(); }"],
    ["a return value", "if ($a) { return $a + 1; } else { return 2; }"],
    ["a throw of a variable", "function f() { if ($a) { throw $e; } else { return 1; } }"],
    ["a comment inside the preceding branch", "if ($a) {\n  // why\n  return 1;\n} else {\n  return 2;\n}"],
    ["a comment after the else block", "if ($a) { return 1; } else { return 2; } // done"],
    ["a nested if in the else body", "if ($a) { return 1; } else if ($b) { work(); }"],
    ["case-insensitive return keywords", "if ($a) { RETURN 1; } else { return 2; }"],
  ];

  it.each(REPORTED)("reports %s", (_, body) => {
    expect(findingsOf(body)).toHaveLength(1);
  });

  it.each([
    "if ($a) { work(); } else if ($b) { return 1; } else { other(); }",
    "if ($a) if ($b) return 1; else other();",
    "while ($a) if ($b) return 1; else other();",
    "foreach ($a as $b) if ($b) { return 1; } else { other(); }",
    "do if ($a) return 1; else other(); while ($b);",
  ])("leaves alone an else whose body would leave the outer statement: %s", (body) => {
    expect(findingsOf(body)).toEqual([]);
  });

  it.each([
    "switch ($a) { case 1: if ($b) { return 1; } else { other(); } }",
    "switch ($a) { default: if ($b) { return 1; } else { other(); } }",
    "while ($a): if ($b) { return 1; } else { other(); } endwhile;",
    "namespace A { if ($b) { return 1; } else { other(); } }",
  ])("reports an if in a statement list: %s", (body) => {
    expect(findingsOf(body)).toHaveLength(1);
  });

  // PHP may declare these before it runs the file, so without the `else` the condition would find them.
  it.each([
    "if (function_exists('f')) { return 1; } else { function f() {} }",
    "if ($a) { return 1; } elseif ($b) { throw $e; } else { work(); function f() {} }",
    "if ($a) { return 1; } else { #[A] function f() {} }",
    "if ($a) { return 1; } else { function f() {} // note\n}",
    "if (class_exists('C')) { return 1; } else { class C {} }",
    "if ($a) { return 1; } else { abstract class C extends D {} }",
    "if ($a) { return 1; } else { interface I {} }",
    "if ($a) { return 1; } else { trait T {} }",
    "if ($a) { return 1; } else { { function f() {} } }",
    "{ if ($a) { return 1; } else { function f() {} } }",
    "namespace N; if ($a) { return 1; } else { function f() {} }",
    "namespace N { if ($a) { return 1; } else { function f() {} } }",
  ])("leaves alone an else that declares something outside of any function: %s", (body) => {
    expect(findingsOf(body)).toEqual([]);
  });

  it.each([
    // PHP declares an enum only when it reaches it.
    "if (enum_exists('E')) { return 1; } else { enum E {} }",
    "function g() { if ($a) { return 1; } else { function f() {} } }",
    "class C { function g() { if ($a) { return 1; } else { class D {} } } }",
    "$g = function () { if ($a) { return 1; } else { { function f() {} } } };",
    "if ($b) { if ($a) { return 1; } else { function f() {} } }",
    "if ($b): if ($a) { return 1; } else { function f() {} } endif;",
    "switch ($b) { case 1: if ($a) { return 1; } else { function f() {} } }",
    "try { if ($a) { return 1; } else { function f() {} } } finally {}",
    "declare(ticks=1) { if ($a) { return 1; } else { function f() {} } }",
    "if ($a) { return 1; } else { if ($b) { function f() {} } }",
    "if ($a) { function f() {} return 1; } else { work(); }",
    "if ($a) { return 1; } else { $c = new class {}; $f = function () {}; }",
  ])("reports an else whose declarations still wait for the code around them: %s", (body) => {
    expect(findingsOf(body)[0]?.change).toBeDefined();
  });

  it("reports the final else of an elseif chain once and never an elseif keyword", () => {
    const body = "if ($a) { return 1; } elseif ($b) { return 2; } else { return 3; }";
    const state = stateOf(body);
    const all = unnecessaryElseBranches(state);
    expect(all).toHaveLength(1);
    expect(state.sliceDoc(all[0]!.from, all[0]!.to)).toBe("else");
    expect(all[0]!.message).toBe(MESSAGE);
  });

  const LEFT_ALONE: Array<[string, string]> = [
    ["a preceding branch that does not terminate", "if ($a) { work(); } else { return 1; }"],
    ["an if without else", "if ($a) { return 1; }"],
    ["an elseif chain without a final else", "if ($a) { return 1; } elseif ($b) { return 2; }"],
    ["an elseif branch that does not terminate", "if ($a) { return 1; } elseif ($b) { work(); } else { return 3; }"],
    ["alternative syntax", "if ($a): return 1; else: return 2; endif;"],
    ["an alternative-syntax chain", "if ($a): return 1; elseif ($b): return 2; else: return 3; endif;"],
    ["a comment between the branch and else", "if ($a) { return 1; } // note\nelse { return 2; }"],
    ["a block comment between the branch and else", "if ($a) return 1; /* note */ else return 2;"],
    ["a comment between else and its block", "if ($a) { return 1; } else /* note */ { return 2; }"],
    ["a comment between else and its statement", "if ($a) return 1; else /* note */ return 2;"],
    ["a line comment between else and its block", "if ($a) { return 1; } else // note\n{ return 2; }"],
    ["exit", "if ($a) { exit; } else { return 1; }"],
    ["die", "if ($a) { die('stop'); } else { return 1; }"],
    ["a nested if as the last statement", "if ($a) { work(); if ($b) { return 1; } } else { return 2; }"],
    ["a nested if/else as the last statement", "if ($a) { if ($b) { work(); } else { return 2; } } else { return 3; }"],
    ["a loop as the last statement", "if ($a) { while ($b) { return 1; } } else { return 2; }"],
    ["a try statement as the last statement", "if ($a) { try { return 1; } finally { } } else { return 2; }"],
    ["a switch as the last statement", "if ($a) { switch ($b) { case 1: return 1; } } else { return 2; }"],
    ["goto", "if ($a) { goto done; } else { return 2; }"],
    ["a bare return", "if ($a) { return; } else { return 2; }"],
    ["a break", "if ($a) { break; } else { return 2; }"],
    ["a throw used as an assignment value", "if ($a) { $x = throw new E(); } else { return 2; }"],
    ["a return wrapped in a block inside the branch", "if ($a) { { return 1; } } else { return 2; }"],
    ["an incomplete if", "if ($a) { return 1; } else"],
    ["an incomplete else block", "if ($a) { return 1; } else { return 2;"],
    ["an incomplete preceding block", "if ($a) { return 1; else { return 2; }"],
    ["an if with a broken condition", "if ($a ==) { return 1; } else { return 2; }"],
    ["a return without a semicolon", "if ($a) { return 1 } else { return 2; }"],
  ];

  it.each(LEFT_ALONE)("leaves %s alone", (_, body) => {
    expect(findingsOf(body)).toEqual([]);
  });

  it("reports an else body with comments but offers no fix", () => {
    for (const body of [
      "if ($a) { return 1; } else { // note\n  return 2;\n}",
      "if ($a) { return 1; } else { /* note */ return 2; }",
      "if ($a) return 1; else return /* note */ 2;",
    ]) {
      const all = findingsOf(body);
      expect(all, body).toHaveLength(1);
      expect(all[0]!.change, body).toBeUndefined();
      expect(all[0]!.caret, body).toBeUndefined();
    }
  });

  it("offers no fix when the else of an outer if would move to an inner one", () => {
    for (const body of [
      "if ($a): if ($b) { return 1; } else { if ($c) f(); } else: g(); endif;",
      "if ($a): if ($b) { return 1; } else { foreach ($c as $d) if ($d) f(); } /* c */ elseif ($e): g(); endif;",
      "if ($a): if ($b) { return 1; } else {} else: g(); endif;",
    ]) {
      const all = findingsOf(body);
      expect(all, body).toHaveLength(1);
      expect(all[0]!.change, body).toBeUndefined();
    }
    expect(removed("if ($a): if ($b) { return 1; } else { if ($c) f(); else h(); } else: g(); endif;")).toBe(
      "if ($a): if ($b) { return 1; } if ($c) f(); else h(); else: g(); endif;",
    );
    expect(removed("if ($a): if ($b) { return 1; } else { if ($c) f(); } ?><b>t</b><?php else: g(); endif;")).toBe(
      "if ($a): if ($b) { return 1; } if ($c) f(); ?><b>t</b><?php else: g(); endif;",
    );
    expect(removed("if ($a): if ($b) { return 1; } else { if ($c) f(); } endif;")).toBe(
      "if ($a): if ($b) { return 1; } if ($c) f(); endif;",
    );
  });
});

describe("the Remove else fix edit", () => {
  const FIXED: Array<[string, string, string]> = [
    ["a one-line if and else block", "if ($a) { return 1; } else { return 2; }", "if ($a) { return 1; } return 2;"],
    [
      "a one-line else block with several statements",
      "if ($a) { return 1; } else { a(); b(); }",
      "if ($a) { return 1; } a(); b();",
    ],
    ["single statements on one line", "if ($a) return 1; else return 2;", "if ($a) return 1; return 2;"],
    ["single statements without spaces", "if ($a)return 1;else return 2;", "if ($a)return 1; return 2;"],
    ["a one-line throw", "if ($a) throw new E(); else return 1;", "if ($a) throw new E(); return 1;"],
    [
      "a multi-line else block",
      "if ($a) {\n  return 1;\n} else {\n  return 2;\n}\n",
      "if ($a) {\n  return 1;\n}\nreturn 2;\n",
    ],
    [
      "a nested multi-line else block",
      "function f() {\n  if ($a) {\n    return 1;\n  } else {\n    return 2;\n    work();\n  }\n}\n",
      "function f() {\n  if ($a) {\n    return 1;\n  }\n  return 2;\n  work();\n}\n",
    ],
    [
      "an else on its own line",
      "if ($a) {\n  return 1;\n}\nelse {\n  return 2;\n}\n",
      "if ($a) {\n  return 1;\n}\nreturn 2;\n",
    ],
    [
      "single statements on separate lines",
      "if ($a)\n  return 1;\nelse\n  return 2;\n",
      "if ($a)\n  return 1;\nreturn 2;\n",
    ],
    [
      "nested single statements on separate lines",
      "function f() {\n  if ($a)\n    return 1;\n  else\n    return 2;\n}\n",
      "function f() {\n  if ($a)\n    return 1;\n  return 2;\n}\n",
    ],
    [
      "an elseif chain",
      "if ($a) { return 1; } elseif ($b) { return 2; } else { return 3; }",
      "if ($a) { return 1; } elseif ($b) { return 2; } return 3;",
    ],
    ["an else if body", "if ($a) { return 1; } else if ($b) { work(); }", "if ($a) { return 1; } if ($b) { work(); }"],
    ["an empty else block", "if ($a) { return 1; } else {}", "if ($a) { return 1; }"],
    ["an empty multi-line else block", "if ($a) {\n  return 1;\n} else {\n}\n", "if ($a) {\n  return 1;\n}\n"],
    [
      "a comment after the else block",
      "if ($a) {\n  return 1;\n} else {\n  return 2;\n} // done\n",
      "if ($a) {\n  return 1;\n}\nreturn 2; // done\n",
    ],
    [
      "a comment inside the preceding branch",
      "if ($a) {\n  // why\n  return 1;\n} else {\n  return 2;\n}\n",
      "if ($a) {\n  // why\n  return 1;\n}\nreturn 2;\n",
    ],
    [
      "a multi-line single statement",
      "if ($a)\n  return 1;\nelse\n  throw new E(\n    1,\n    2,\n  );\n",
      "if ($a)\n  return 1;\nthrow new E(\n  1,\n  2,\n);\n",
    ],
    [
      "an else block with content on the opening brace line",
      "function f() {\n  if ($a) {\n    return 1;\n  } else { work();\n    more();\n  }\n}\n",
      "function f() {\n  if ($a) {\n    return 1;\n  }\n  work();\n  more();\n}\n",
    ],
  ];

  it.each(FIXED)("removes %s", (_, body, expected) => {
    expect(removed(body)).toBe(expected);
  });

  /** `else` of a function, where the body moves one level to the left. */
  const inFunction = (body: string) =>
    `function f() {\n    if ($a) {\n        return 1;\n    } else {\n${body}\n    }\n}\n`;
  const unwrapped = (body: string) => `function f() {\n    if ($a) {\n        return 1;\n    }\n${body}\n}\n`;

  it.each([
    [
      "a string with lines at the margin",
      '        $q = "SELECT *\nFROM t\n  WHERE x";\n        run($q);',
      '    $q = "SELECT *\nFROM t\n  WHERE x";\n    run($q);',
    ],
    [
      "a string with deeper lines",
      "        $q = 'a\n            b\n        c';\n        run($q);",
      "    $q = 'a\n            b\n        c';\n    run($q);",
    ],
    [
      "blanks at the ends of a string's lines and blank lines in it",
      '        $q = "a  \n   \n\nb\t\nc";  \n        run($q);',
      '    $q = "a  \n   \n\nb\t\nc";\n    run($q);',
    ],
    [
      "a string with an interpolated expression over several lines",
      "        $q = \"a {$b[\n        'c'\n        ]}\n        d\";",
      "    $q = \"a {$b[\n        'c'\n        ]}\n        d\";",
    ],
    [
      "a heredoc closed at the margin",
      "        $q = <<<SQL\n  a $b\n    c  \nSQL;\n        run($q);",
      "    $q = <<<SQL\n  a $b\n    c  \nSQL;\n    run($q);",
    ],
    [
      "a nowdoc with an indented end",
      "        $q = <<<'SQL'\n          a\n\n        SQL;\n        run($q);",
      "    $q = <<<'SQL'\n          a\n\n        SQL;\n    run($q);",
    ],
    ["a shell command", "        $q = `ls \\\n  -l`;\n        run($q);", "    $q = `ls \\\n  -l`;\n    run($q);"],
    [
      "HTML",
      "        run(); ?>\n  <pre>\n a  \n\n        </pre>\n        <?php\n        run();",
      "    run(); ?>\n  <pre>\n a  \n\n        </pre>\n        <?php\n    run();",
    ],
  ])("keeps the text of %s", (_, body, expected) => {
    expect(removed(inFunction(body))).toBe(unwrapped(expected));
  });

  it.each([
    ["function f($a) { if ($a) { return 1; } else { ?>x<?php }}", "function f($a) { if ($a) { return 1; } ?>x<?php }"],
    [
      "if ($a) {\n  return 1;\n} else {\n  ?>\n<p>\n  <?php }?>\nx",
      "if ($a) {\n  return 1;\n}\n?>\n<p>\n  <?php ?>\nx",
    ],
    ["if ($a) { return 1; } else { ?>x<?php } ?>y", "if ($a) { return 1; } ?>x<?php ?>y"],
  ])("keeps a blank after `<?php` at the end of the else block: %s", (body, expected) => {
    expect(removed(body)).toBe(expected);
  });

  it("keeps the text of a string that starts on the line of the brace", () => {
    expect(removed('if ($a) {\n  return 1;\n} else { $q = "a  \n\n  b";\n  run($q);\n}\n')).toBe(
      'if ($a) {\n  return 1;\n}\n$q = "a  \n\n  b";\nrun($q);\n',
    );
  });

  it("keeps the text of a string in a single statement on its own line", () => {
    expect(removed('if ($a)\n    return 1;\nelse\n    return g("a\n      b\n    c",\n        2,\n    );\n')).toBe(
      'if ($a)\n    return 1;\nreturn g("a\n      b\n    c",\n    2,\n);\n',
    );
  });

  it("keeps the text of a string with CRLF line endings", () => {
    const body = '  $q = "a  \r\n    b";\r\n  run($q);\r\n';
    expect(removed(`if ($a) {\r\n  return 1;\r\n} else {\r\n${body}}\r\n`, { eol: "\r\n" })).toBe(
      'if ($a) {\r\n  return 1;\r\n}\r\n$q = "a  \r\n    b";\r\nrun($q);\r\n',
    );
  });

  it("keeps CRLF line endings when unwrapping", () => {
    expect(removed("if ($a) {\r\n  return 1;\r\n} else {\r\n  return 2;\r\n}\r\n", { eol: "\r\n" })).toBe(
      "if ($a) {\r\n  return 1;\r\n}\r\nreturn 2;\r\n",
    );
    expect(removed("if ($a)\r\n  return 1;\r\nelse\r\n  return 2;\r\n", { eol: "\r\n" })).toBe(
      "if ($a)\r\n  return 1;\r\nreturn 2;\r\n",
    );
  });

  it("leaves no finding after the fix", () => {
    for (const body of [
      "if ($a) { return 1; } else { return 2; }",
      "if ($a) return 1; else return 2;",
      "if ($a) {\n  return 1;\n} elseif ($b) {\n  return 2;\n} else {\n  return 3;\n}\n",
      "function f() {\n  if ($a) {\n    return 1;\n  } else {\n    return 2;\n    work();\n  }\n}\n",
    ]) {
      const state = stateOf(body);
      const [found] = unnecessaryElseBranches(state);
      expect(found?.change, body).toBeDefined();
      const after = state.update({ changes: found!.change! }).state;
      expect(unnecessaryElseBranches(after), body).toEqual([]);
    }
  });
});

describe("the Remove else action", () => {
  it("is offered at the caret with its label, icon and quick-fix mark", () => {
    const view = mount("<?php if ($a) { return 1; } ¦else { return 2; }");
    const [action, ...rest] = phpUnnecessaryElseBranchIntentions(view);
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
    ["the start of else", "<?php if ($a) { return 1; } ¦else { return 2; }"],
    ["the middle of else", "<?php if ($a) { return 1; } el¦se { return 2; }"],
    ["the end of else", "<?php if ($a) { return 1; } else¦ { return 2; }"],
    ["an else with single-statement branches", "<?php if ($a) return 1; ¦else return 2;"],
    ["an elseif chain's final else", "<?php if ($a) return 1; elseif ($b) return 2; ¦else return 3;"],
  ])("is offered with the caret on %s", (_, marked) => {
    expect(phpUnnecessaryElseBranchIntentions(mount(marked))).toHaveLength(1);
  });

  it.each([
    ["away from the statement", "<?php if ($a) { return 1; } else { return 2; }¦"],
    ["on the if condition", "<?php if ($a¦) { return 1; } else { return 2; }"],
    ["on the preceding branch", "<?php if ($a) { return ¦1; } else { return 2; }"],
    ["before the else keyword", "<?php if ($a) { return 1; }¦ else { return 2; }"],
    ["on the else body", "<?php if ($a) { return 1; } else { return ¦2; }"],
    ["on an if without else", "<?php if ($a) { return ¦1; }"],
    ["on an else whose preceding branch does not terminate", "<?php if ($a) { work(); } ¦else { return 2; }"],
    ["on an else body with comments", "<?php if ($a) { return 1; } ¦else { /* note */ return 2; }"],
    ["in a non-empty selection", "<?php if ($a) { return 1; } ¦else { return 2; }¦"],
  ])("is not offered %s", (_, marked) => {
    expect(phpUnnecessaryElseBranchIntentions(mount(marked))).toEqual([]);
  });

  it("is offered at the caret even while the inspection is off", () => {
    setEnabled(false);
    const view = mount("<?php if ($a) { return 1; } ¦else { return 2; }");
    expect(phpUnnecessaryElseBranchIntentions(view)).toHaveLength(1);
  });

  it("removes the else and moves the caret to the unwrapped body", () => {
    const view = mount("<?php if ($a) { return 1; } ¦else { return 2; }");
    const [action] = phpUnnecessaryElseBranchIntentions(view);
    void action!.run();
    expect(view.state.doc.toString()).toBe("<?php if ($a) { return 1; } return 2;");
    expect(view.state.selection.main.head).toBe(view.state.doc.toString().indexOf("return 2"));
  });

  it("revalidates at run time and does nothing when the finding is gone", () => {
    const view = mount("<?php if ($a) { return 1; } ¦else { return 2; }");
    const [action] = phpUnnecessaryElseBranchIntentions(view);
    const { from, to } = offsetsOf(view, "else");
    view.dispatch({ changes: { from, to, insert: "work();" } });
    const before = view.state.doc.toString();
    void action!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount("<?php if ($a) { return 1; } ¦else { return 2; } // end");
    const [action] = phpUnnecessaryElseBranchIntentions(view);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const before = view.state.doc.toString();
    void action!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("<?php if ($a) { return 1; } ¦else { return 2; }", options);
      const { from, to } = offsetsOf(view, "else");
      expect(phpUnnecessaryElseBranchIntentions(view)).toEqual([]);
      expect(phpUnnecessaryElseBranchFixes(view, from, to)).toEqual([]);
    }
    expect(phpUnnecessaryElseBranchIntentions(mount("<?php if ($a) { return 1; } ¦else { return 2; }¦"))).toEqual([]);
  });

  it("fixes the else of a diagnostic range", () => {
    const view = mount("<?php if ($a) { return 1; } else { return 2; }\n");
    const { from, to } = offsetsOf(view, "else");
    const [fix, ...rest] = phpUnnecessaryElseBranchFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({ id: INTENTION_ID, label: LABEL, icon: "bulb", quickFix: true, emphasis: true });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("<?php if ($a) { return 1; } return 2;\n");
  });

  it("returns a fix for each finding in a wider range, and none for other code", () => {
    const view = mount("<?php if ($a) { return 1; } else { return 2; }\nif ($b) { return 3; } else { return 4; }\n");
    const first = offsetsOf(view, "else");
    const second = offsetsOf(view, "else", first.to);
    expect(phpUnnecessaryElseBranchFixes(view, first.from, second.to).map((fix) => fix.label)).toEqual([LABEL, LABEL]);
    const unrelated = offsetsOf(view, "<?php");
    expect(phpUnnecessaryElseBranchFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("offers no fix when the else body contains comments", () => {
    const view = mount("<?php if ($a) { return 1; } else { /* note */ return 2; }\n");
    const { from, to } = offsetsOf(view, "else");
    expect(phpUnnecessaryElseBranchFixes(view, from, to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("<?php if ($a) { return 1; } else { return 2; }\n");
    const { from, to } = offsetsOf(view, "else");
    const [fix] = phpUnnecessaryElseBranchFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "// changed\n" } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("does nothing when the finding is gone at run time", () => {
    const view = mount("<?php if ($a) { return 1; } else { return 2; }\n");
    const { from, to } = offsetsOf(view, "else");
    const [fix] = phpUnnecessaryElseBranchFixes(view, from, to);
    view.dispatch({ changes: { from, to, insert: "work();" } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });
});

describe("in the PHP semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("<?php if ($a) { return 1; } ¦else { return 2; }");
    const { from, to } = offsetsOf(view, "else");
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

  it("publishes hint diagnostics after a pause with exact ranges, messages, source and code", async () => {
    const text = "<?php\nif ($a) {\n  return 1;\n} else {\n  return 2;\n}\n";
    const view = open(text);
    await settle();
    const doc = view.state.doc;
    const { from, to } = offsetsOf(view, "else");
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: offsetsToRange(doc, from, to),
        severity: "hint",
        message: MESSAGE,
        source: "PHP",
        code: PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION,
      },
    ]);
  });

  it("waits for a pause before reporting", async () => {
    open("<?php if ($a) { return 1; } else { return 2; }\n");
    expect(diagnosticsFor(PATH)).toEqual([]);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("is on by default at the none (hint) level and still offers the fix at the caret", async () => {
    useProject.setState({ settings: null });
    const view = open("<?php if ($a) { return 1; } ¦else { return 2; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("hint");
    expect(phpUnnecessaryElseBranchIntentions(view).map((action) => action.label)).toEqual([LABEL]);
    const { from, to } = offsetsOf(view, "else");
    expect(phpUnnecessaryElseBranchFixes(view, from, to).map((action) => action.label)).toEqual([LABEL]);
  });

  it("updates the diagnostics after an edit and clears a fixed one", async () => {
    const view = open("<?php if ($a) { return 1; } else { return 2; }\nif ($b) { return 3; } else { return 4; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = offsetsOf(view, "else");
    const [fix] = phpUnnecessaryElseBranchFixes(view, first.from, first.to);
    void fix!.run();
    expect(view.state.doc.toString()).toBe(
      "<?php if ($a) { return 1; } return 2;\nif ($b) { return 3; } else { return 4; }\n",
    );
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([offsetsOf(view, "else")]);
  });

  it("computes positions from the document as it is when it runs", async () => {
    const view = open("<?php if ($a) { return 1; } else { return 2; }\n");
    view.dispatch({ changes: { from: "<?php ".length, insert: "// note\n" } });
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([offsetsOf(view, "else")]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("<?php if ($a) { return 1; } else { return 2; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, "else");
    expect(phpUnnecessaryElseBranchFixes(view, from, to)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(phpUnnecessaryElseBranchFixes(view, from, to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(phpUnnecessaryElseBranchFixes(view, from, to)).toHaveLength(1);
  });

  it("uses the profile's severity override", async () => {
    open("<?php if ($a) { return 1; } else { return 2; }\n");
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("hint");
    setSeverity("warning");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => d.severity)).toEqual(["warning"]);
    setSeverity("error");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => d.severity)).toEqual(["error"]);
  });

  it.each([
    ["a read-only file", { readOnly: true }],
    ["a read-only editor", { stateReadOnly: true }],
  ])("still publishes diagnostics in %s but offers no fix", async (_, options) => {
    const view = open("<?php if ($a) { return 1; } ¦else { return 2; }\n", options);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, "else");
    expect(phpUnnecessaryElseBranchFixes(view, from, to)).toEqual([]);
    expect(phpUnnecessaryElseBranchIntentions(view)).toEqual([]);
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
    const view = open("<?php if ($a) { return 1; } else { return 2; }\n");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => [d.source, d.message])).toEqual([
      ["Other", "Other problem"],
      ["PHP", MESSAGE],
    ]);
    const { from, to } = offsetsOf(view, "else");
    view.dispatch({ changes: { from, to, insert: "work();" } });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([other]);
  });

  it("reports nothing in a library source", async () => {
    open("<?php if ($a) { return 1; } else { return 2; }\n", { path: LIBRARY_PATH });
    await settle();
    expect(diagnosticsFor(LIBRARY_PATH)).toEqual([]);
  });

  it("cancels a pending report and clears published diagnostics when destroyed", async () => {
    const pending = open("<?php if ($a) { return 1; } else { return 2; }\n");
    unmount(pending);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const published = open("<?php if ($a) { return 1; } else { return 2; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    unmount(published);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("is installed by lspExtensions for PHP files only", () => {
    const ctx = (language: string) => ({ doc: 1, path: `/p/a.${language}`, language, uiMode: language }) as never;
    const php = lspExtensions(ctx("php"));
    expect(php.length).toBeGreaterThan(lspExtensions(ctx("plaintext")).length);
  });
});
