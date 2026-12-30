import "./index";
import { afterEach, describe, expect, it } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import { phpStatementIntentions } from "./statementIntentions";

const PREFIX = "<?php\n";
const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `source` with the caret at the `¦`. */
function viewOf(source: string, readOnly = false) {
  const caret = source.indexOf("¦");
  const state = completedSyntaxState(
    EditorState.create({
      doc: source.slice(0, caret) + source.slice(caret + 1),
      selection: { anchor: caret },
      extensions: [support!, indentUnit.of("    "), EditorState.readOnly.of(readOnly)],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const ids = (code: string) => phpStatementIntentions(viewOf(PREFIX + code)).map((i) => i.id);

/** `code` after the intention `id` at the `¦`, or null when it isn't offered. */
function applied(id: string, code: string, prefix = PREFIX): string | null {
  const view = viewOf(prefix + code);
  const row = phpStatementIntentions(view).find((i) => i.id === id);
  if (!row) return null;
  void row.run();
  return view.state.doc.toString().slice(prefix.length);
}

describe("Add braces", () => {
  it.each([
    ["i¦f ($a) foo();", "if ($a) {\n    foo();\n}"],
    ["if ($a)\n    foo();\nel¦se\n    bar();", "if ($a)\n    foo();\nelse {\n    bar();\n}"],
    ["i¦f ($a) foo(); else bar();", "if ($a) {\n    foo();\n} else bar();"],
    ["if ($a) {} else¦if ($b) foo();", "if ($a) {} elseif ($b) {\n    foo();\n}"],
    ["fore¦ach ($xs as $x) echo $x;", "foreach ($xs as $x) {\n    echo $x;\n}"],
    ["f¦or ($i = 0; $i < 3; $i++) f($i);", "for ($i = 0; $i < 3; $i++) {\n    f($i);\n}"],
    ["wh¦ile ($a) $a--;", "while ($a) {\n    $a--;\n}"],
    ["d¦o $a--; while ($a);", "do {\n    $a--;\n} while ($a);"],
    [
      "function f() {\n    i¦f ($a)\n        foreach ($b as $c)\n            g($c);\n}",
      "function f() {\n    if ($a) {\n        foreach ($b as $c)\n            g($c);\n    }\n}",
    ],
  ])("%s", (code, result) => {
    expect(applied("php.addBraces", code)).toBe(result);
  });

  it("names the statement", () => {
    const labels = (code: string) => phpStatementIntentions(viewOf(PREFIX + code)).map((i) => i.label);
    expect(labels("fore¦ach ($xs as $x) f();")).toContain("Add braces to 'foreach' statement");
    expect(labels("if ($a) f(); el¦se g();")).toContain("Add braces to 'else' statement");
  });

  it("leaves braced, alternative, empty and commented bodies and else-if alone", () => {
    expect(ids("i¦f ($a) { f(); }")).not.toContain("php.addBraces");
    expect(ids("i¦f ($a): f(); endif;")).not.toContain("php.addBraces");
    expect(ids("wh¦ile ($a);")).not.toContain("php.addBraces");
    expect(ids("i¦f ($a) /* x */ f();")).not.toContain("php.addBraces");
    expect(ids("if ($a) f(); el¦se if ($b) g();")).not.toContain("php.addBraces");
    expect(ids("if ($a) f¦oo();")).not.toContain("php.addBraces");
  });

  it.each([
    ["i¦f ($a) echo $x ?>\n<p>end</p>", "if ($a) {\n    echo $x;\n} ?>\n<p>end</p>"],
    ["i¦f ($a) echo $x; ?>\n<p>end</p>", "if ($a) {\n    echo $x;\n} ?>\n<p>end</p>"],
    ["if ($a) f(); el¦se g() ?>", "if ($a) f(); else {\n    g();\n} ?>"],
    ["fore¦ach ($xs as $x) echo $x ?><b><?php g();", "foreach ($xs as $x) {\n    echo $x;\n} ?><b><?php g();"],
    ["i¦f ($a) if ($b) echo $x ?>\ntail", "if ($a) {\n    if ($b) echo $x;\n} ?>\ntail"],
    ["i¦f ($a) foreach ($b as $c) { f($c); } ?>", "if ($a) {\n    foreach ($b as $c) { f($c); }\n} ?>"],
    [
      "i¦f ($a) foreach ($b as $c): f($c); endforeach ?>",
      "if ($a) {\n    foreach ($b as $c): f($c); endforeach;\n} ?>",
    ],
    ["i¦f ($a) $f = function () { g(); } ?>", "if ($a) {\n    $f = function () { g(); };\n} ?>"],
  ])("closes a statement that ended at ?>, and leaves the HTML after it outside: %s", (code, result) => {
    expect(applied("php.addBraces", code)).toBe(result);
  });

  it("adds no second ; after a global or static", () => {
    expect(applied("php.addBraces", "i¦f ($a) if ($b) global $x;")).toBe("if ($a) {\n    if ($b) global $x;\n}");
    expect(applied("php.addBraces", "i¦f ($a) if ($b) static $x ?>")).toBe("if ($a) {\n    if ($b) static $x;\n} ?>");
  });

  it.each([
    "i¦f ($a) echo $x ?>\n<?php else echo $y;",
    "if ($a) fore¦ach ($xs as $x) f() ?>\n<?php else g();",
    "if ($a) if ($b) f(); el¦se g() ?>\n<?php else h();",
    "fore¦ach ($xs as $x) if ($x) f() ?>\n<?php else g();",
    "do i¦f ($a) f() ?>\n<?php while ($b);",
    "d¦o if ($a) f() ?>\n<?php while ($b);",
  ])("is not offered when an else or while continues after the ?>: %s", (code) => {
    expect(ids(code)).not.toContain("php.addBraces");
  });

  it("is offered in front of a separate while loop and in alternative syntax", () => {
    expect(ids("i¦f ($a) f() ?>\n<?php while ($b) g();")).toContain("php.addBraces");
    expect(ids("if ($a): fore¦ach ($xs as $x) f() ?>\n<?php else: g(); endif;")).toContain("php.addBraces");
  });
});

describe("Remove braces", () => {
  it.each([
    ["i¦f ($a) {\n    foo();\n}", "if ($a)\n    foo();"],
    ["if ($a) {\n    foo();\n} el¦se {\n    bar();\n}", "if ($a) {\n    foo();\n} else\n    bar();"],
    ["i¦f ($a) {\n    foo();\n} else {\n    bar();\n}", "if ($a)\n    foo();\nelse {\n    bar();\n}"],
    ["fore¦ach ($xs as $x) { echo $x; }", "foreach ($xs as $x)\n    echo $x;"],
    ["d¦o {\n    $a--;\n} while ($a);", "do\n    $a--;\nwhile ($a);"],
    ["wh¦ile ($a) {\n    if ($b) f();\n}", "while ($a)\n    if ($b) f();"],
  ])("%s", (code, result) => {
    expect(applied("php.removeBraces", code)).toBe(result);
  });

  it("leaves bodies that are not a single plain statement alone", () => {
    expect(ids("i¦f ($a) { f(); g(); }")).not.toContain("php.removeBraces");
    expect(ids("i¦f ($a) {}")).not.toContain("php.removeBraces");
    expect(ids("i¦f ($a) { // why\n f(); }")).not.toContain("php.removeBraces");
    expect(ids("i¦f ($a) { function g() {} }")).not.toContain("php.removeBraces");
    // The else would move to the inner if.
    expect(ids("i¦f ($a) { if ($b) f(); } else g();")).not.toContain("php.removeBraces");
    expect(ids("i¦f ($a) { foreach ($b as $c) if ($c) f(); } else g();")).not.toContain("php.removeBraces");
    expect(ids("i¦f ($a) { foreach ($b as $c) { if ($c) f(); } } else g();")).toContain("php.removeBraces");
  });

  it.each([
    "i¦f ($a) { if ($b) f(); } /* c */ else g();",
    "i¦f ($a) { if ($b) f(); } // c\nelseif ($c) g();",
    "if ($a) fore¦ach ($xs as $x) { if ($x) f(); } else g();",
    "if ($a) if ($b) f(); el¦se { if ($c) g(); } else h();",
    "if ($a): fore¦ach ($xs as $x) { if ($x) f(); } else: g(); endif;",
    "if ($a): wh¦ile ($b) { if ($c) f(); } /* c */ elseif ($d): g(); endif;",
  ])("keeps the braces that keep an else from an inner if: %s", (code) => {
    expect(ids(code)).not.toContain("php.removeBraces");
  });

  it("removes the braces when no else can move", () => {
    expect(applied("php.removeBraces", "i¦f ($a) { if ($b) f(); else g(); } /* c */ else h();")).toBe(
      "if ($a)\n    if ($b) f(); else g(); /* c */ else h();",
    );
    expect(ids("i¦f ($a) { f(); } /* c */ else g();")).toContain("php.removeBraces");
    expect(
      applied("php.removeBraces", "if ($a): fore¦ach ($xs as $x) { if ($x) f(); } ?>\n<?php else: g(); endif;"),
    ).toBe("if ($a): foreach ($xs as $x)\n    if ($x) f(); ?>\n<?php else: g(); endif;");
    expect(ids("i¦f ($a) { do if ($b) f(); while ($c); } else g();")).toContain("php.removeBraces");
    expect(ids("if ($a) { fore¦ach ($xs as $x) { if ($x) f(); } } else g();")).toContain("php.removeBraces");
    expect(ids("if ($a): wh¦ile ($b) { if ($c) f(); } endif;")).toContain("php.removeBraces");
  });

  it("keeps the braces around HTML that follows an inner if", () => {
    expect(ids("i¦f ($a) { if ($b) f() ?><b>t</b><?php }")).not.toContain("php.removeBraces");
    expect(ids("i¦f ($a) { foreach ($b as $c) if ($c) { f(); } ?><b>t</b><?php }")).not.toContain("php.removeBraces");
    expect(applied("php.removeBraces", "i¦f ($a) { if ($b) f(); } ?><b>t</b>")).toBe(
      "if ($a)\n    if ($b) f(); ?><b>t</b>",
    );
  });
});

describe("Split into separate declarations", () => {
  it.each([
    [
      "class A {\n    private ?int $a¦ = null, $b = 1;\n}",
      "class A {\n    private ?int $a = null;\n    private ?int $b = 1;\n}",
    ],
    ["class A {\n    const X = 1, ¦Y = 2;\n}", "class A {\n    const X = 1;\n    const Y = 2;\n}"],
    ["const ¦X = 1, Y = 2;", "const X = 1;\nconst Y = 2;"],
    ["function f() {\n    static $a¦, $b = 0;\n}", "function f() {\n    static $a;\n    static $b = 0;\n}"],
    ["function f() {\n    glo¦bal $a, $b;\n}", "function f() {\n    global $a;\n    global $b;\n}"],
  ])("%s", (code, result) => {
    expect(applied("php.splitDeclaration", code)).toBe(result);
  });

  it("leaves single declarations and comments alone", () => {
    expect(ids("class A { public $a¦; }")).not.toContain("php.splitDeclaration");
    expect(ids("class A { public $a¦, /* b */ $b; }")).not.toContain("php.splitDeclaration");
    expect(ids("class A { public $a = fn() => $¦x, $b; }")).not.toContain("php.splitDeclaration");
  });
});

describe("Split into separate assignments", () => {
  it.each([
    ["$a = $¦b = 0;", "$b = 0;\n$a = $b;"],
    [
      "function f() {\n    $this->x = $a = $b ¦= g();\n}",
      "function f() {\n    $b = g();\n    $a = $b;\n    $this->x = $a;\n}",
    ],
  ])("%s", (code, result) => {
    expect(applied("php.splitAssignment", code)).toBe(result);
  });

  it("needs plain variables in the middle and a statement of its own", () => {
    expect(ids("$a = $o->¦b = 0;")).not.toContain("php.splitAssignment");
    expect(ids("$a¦ = 0;")).not.toContain("php.splitAssignment");
    expect(ids("$a = $b += ¦1;")).not.toContain("php.splitAssignment");
    expect(ids("if ($c) $a = $¦b = 0;")).not.toContain("php.splitAssignment");
    expect(ids("$a = &$¦b;")).not.toContain("php.splitAssignment");
  });
});

describe("Add 'declare(strict_types=1)'", () => {
  it("inserts it after the opening tag", () => {
    expect(applied("php.addStrictTypes", "<?p¦hp\n\nnamespace App;\n", "")).toBe(
      "<?php\n\ndeclare(strict_types=1);\n\nnamespace App;\n",
    );
    expect(applied("php.addStrictTypes", "<?php¦ echo 1;", "")).toBe("<?php\n\ndeclare(strict_types=1);\n echo 1;");
  });

  it("is offered only on the opening tag of a file without one", () => {
    expect(ids("¦echo 1;")).not.toContain("php.addStrictTypes");
    expect(applied("php.addStrictTypes", "<?php¦\ndeclare(strict_types=1);\n", "")).toBeNull();
    expect(applied("php.addStrictTypes", "<?php¦ declare(STRICT_TYPES = 0);", "")).toBeNull();
    expect(applied("php.addStrictTypes", "<html>¦<?php echo 1;", "")).toBeNull();
    expect(applied("php.addStrictTypes", "<?php echo¦ 1;", "")).toBeNull();
  });
});

it("is a PHP intention, and not in read-only files", () => {
  const view = viewOf(PREFIX + "i¦f ($a) foo();");
  expect(languageSemantics("php")!.intentions!(view).map((i) => i.id)).toContain("php.addBraces");
  expect(phpStatementIntentions(viewOf(PREFIX + "i¦f ($a) foo();", true))).toEqual([]);
});
