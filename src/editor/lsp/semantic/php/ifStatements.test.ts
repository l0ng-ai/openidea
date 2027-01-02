import "./index";
import { afterEach, describe, expect, it } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import { phpIfStatementIntentions } from "./ifStatements";

const PREFIX = "<?php\n";
const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `code` after `<?php`, with the caret at the `¦`. */
function viewOf(code: string, readOnly = false) {
  const source = PREFIX + code;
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

const ids = (code: string) => phpIfStatementIntentions(viewOf(code)).map((i) => i.id);

/** `code` after the intention `id` at the `¦`, or null when it isn't offered. */
function applied(id: string, code: string): string | null {
  const view = viewOf(code);
  const row = phpIfStatementIntentions(view).find((i) => i.id === id);
  if (!row) return null;
  row.run();
  return view.state.doc.toString().slice(PREFIX.length);
}

describe("Merge 'else-if'", () => {
  it("turns an else holding one if into elseif, with the inner branches", () => {
    expect(
      applied(
        "php.mergeElseIf",
        "if ($a) {\n    a();\n} el¦se {\n    if ($b) {\n        b();\n    } else {\n        c();\n    }\n}",
      ),
    ).toBe("if ($a) {\n    a();\n} elseif ($b) {\n    b();\n} else {\n    c();\n}");
  });

  it("leaves other else blocks alone", () => {
    expect(ids("if ($a) {} el¦se { if ($b) {} c(); }")).not.toContain("php.mergeElseIf");
    expect(ids("if ($a) {} el¦se { // why\n if ($b) {} }")).not.toContain("php.mergeElseIf");
    expect(ids("if ($a) {} el¦se { b(); }")).not.toContain("php.mergeElseIf");
    expect(ids("if ($a) {} else { i¦f ($b) {} }")).not.toContain("php.mergeElseIf");
  });

  it("leaves an else of a statement further out where it is", () => {
    const merge = "php.mergeElseIf";
    expect(ids("if ($z) if ($a) {} el¦se { if ($b) f(); } else g();")).not.toContain(merge);
    expect(ids("if ($z): if ($a) {} el¦se { if ($b) f(); } /* c */ else: g(); endif;")).not.toContain(merge);
    expect(ids("if ($z): if ($a) {} el¦se { if ($b) f(); } endif;")).toContain(merge);
    expect(ids("if ($z): if ($a) {} el¦se { if ($b) f(); } ?><b>t</b><?php else: g(); endif;")).toContain(merge);
    expect(applied(merge, "if ($z) if ($a) {} el¦se { if ($b) f(); else h(); } else g();")).toBe(
      "if ($z) if ($a) {} elseif ($b) f(); else h(); else g();",
    );
  });

  it("leaves HTML after the inner if in the else", () => {
    expect(ids("if ($a) {} el¦se { if ($b) f() ?><b>t</b><?php }")).not.toContain("php.mergeElseIf");
    expect(ids("if ($a) {} el¦se { if ($b) { f(); } ?><b>t</b><?php }")).not.toContain("php.mergeElseIf");
    expect(applied("php.mergeElseIf", "if ($a) {} el¦se { if ($b) { f(); } } ?><b>t</b>")).toBe(
      "if ($a) {} elseif ($b) { f(); } ?><b>t</b>",
    );
  });
});

describe("Split 'else-if'", () => {
  it("moves an elseif and the branches after it into an else block", () => {
    expect(applied("php.splitElseIf", "if ($a) {\n    a();\n} else¦if ($b) {\n    b();\n} else {\n    c();\n}")).toBe(
      "if ($a) {\n    a();\n} else {\n    if ($b) {\n        b();\n    } else {\n        c();\n    }\n}",
    );
  });

  it("splits 'else if' on either keyword", () => {
    const result = "if ($a) {\n} else {\n    if ($b) {\n        b();\n    }\n}";
    expect(applied("php.splitElseIf", "if ($a) {\n} el¦se if ($b) {\n    b();\n}")).toBe(result);
    expect(applied("php.splitElseIf", "if ($a) {\n} else i¦f ($b) {\n    b();\n}")).toBe(result);
  });

  it("is a round trip with Merge 'else-if'", () => {
    const code = "if ($a) {\n    a();\n} elseif ($b) {\n    b();\n}";
    const split = applied("php.splitElseIf", code.replace("elseif", "else¦if"))!;
    expect(applied("php.mergeElseIf", split.replace("else {", "e¦lse {"))).toBe(code);
  });

  it("leaves alternative syntax and multi-line strings alone", () => {
    expect(ids("if ($a): a(); else¦if ($b): b(); endif;")).toEqual([]);
    expect(ids("if ($a) {} else¦if ($b) { $s = 'x\ny'; }")).toEqual([]);
  });

  it.each([
    ["if ($a) f(); else¦if ($b) g() ?>\ntail", "if ($a) f(); else {\n    if ($b) g();\n} ?>\ntail"],
    ["if ($a) f(); el¦se if ($b) g() ?>\ntail", "if ($a) f(); else {\n    if ($b) g();\n} ?>\ntail"],
    ["if ($a) {} else¦if ($b) { g(); } ?>\ntail", "if ($a) {} else {\n    if ($b) { g(); }\n} ?>\ntail"],
  ])("leaves what follows ?> after the else block: %s", (code, result) => {
    expect(applied("php.splitElseIf", code)).toBe(result);
  });

  it("is not offered when an else or while continues after a ?>", () => {
    expect(ids("if ($a) f(); else¦if ($b) g() ?>\n<?php else h();")).not.toContain("php.splitElseIf");
    expect(ids("do if ($a) f(); else¦if ($b) g(); else h() ?>\n<?php while ($c);")).not.toContain("php.splitElseIf");
  });
});

describe("Split into 2 'if' statements", () => {
  it("splits at the caret's &&", () => {
    expect(applied("php.splitIf", "if ($a && $b &¦& $c) {\n    x();\n}")).toBe(
      "if ($a && $b) {\n    if ($c) {\n        x();\n    }\n}",
    );
    expect(applied("php.splitIf", "if ($a &¦& $b && $c) x();")).toBe("if ($a) {\n    if ($b && $c) x();\n}");
  });

  it("needs an if without else, and an && of the condition's chain", () => {
    expect(ids("if ($a &¦& $b) {} else {}")).not.toContain("php.splitIf");
    expect(ids("if ($a &¦& $b) {} elseif ($c) {}")).not.toContain("php.splitIf");
    expect(ids("if ($a || $b &¦& $c) {}")).not.toContain("php.splitIf");
    expect(ids("if (($a &¦& $b) || $c) {}")).not.toContain("php.splitIf");
    expect(ids("if ($a /* c */ &¦& $b) {}")).not.toContain("php.splitIf");
  });

  it.each([
    ["if ($a &¦& $b) f() ?>\ntail", "if ($a) {\n    if ($b) f();\n} ?>\ntail"],
    ["if ($a &¦& $b) { f() ?><b>t</b><?php } ?>tail", "if ($a) {\n    if ($b) { f() ?><b>t</b><?php }\n} ?>tail"],
    ["if ($a &¦& $b) f() // c ?>tail", "if ($a) {\n    if ($b) f();\n} // c ?>tail"],
    ["if ($a &¦& $b) global $x;", "if ($a) {\n    if ($b) global $x;\n}"],
  ])("keeps what follows the if: %s", (code, result) => {
    expect(applied("php.splitIf", code)).toBe(result);
  });

  it("needs an && that PHP applies last", () => {
    expect(ids("if ($a &¦& @$b || $c) x();")).not.toContain("php.splitIf");
    expect(ids("if ($a &¦& @$b ? $c : $d) x();")).not.toContain("php.splitIf");
    expect(applied("php.splitIf", "if ($a &¦& !$b = f()) x();")).toBe("if ($a) {\n    if (!$b = f()) x();\n}");
    expect(applied("php.splitIf", "if ($a &¦& @$b === 1) x();")).toBe("if ($a) {\n    if (@$b === 1) x();\n}");
  });

  it("needs a statement right after the condition", () => {
    expect(ids("if ($a &¦& $b) /* c */ f();")).not.toContain("php.splitIf");
    expect(ids("if ($a &¦& $b) ?>t<?php f();")).not.toContain("php.splitIf");
  });
});

describe("Join two 'if' statements", () => {
  it("joins an if whose only statement is an if, on either keyword", () => {
    const result = "if ($a && $b) {\n    x();\n}";
    expect(applied("php.joinIf", "i¦f ($a) {\n    if ($b) {\n        x();\n    }\n}")).toBe(result);
    expect(applied("php.joinIf", "if ($a) {\n    i¦f ($b) {\n        x();\n    }\n}")).toBe(result);
  });

  it("adds parentheses around looser operands", () => {
    expect(applied("php.joinIf", "i¦f ($a || $b) {\n    if ($c = f()) x();\n}")).toBe(
      "if (($a || $b) && ($c = f())) x();",
    );
  });

  it.each([
    ["!$row = f()", "$ok", "(!$row = f()) && $ok"],
    ["$a && $row = f()", "$row->ok", "($a && $row = f()) && $row->ok"],
    ["$a && include 'x.php'", "$b", "($a && include 'x.php') && $b"],
    ["@$a || $b", "$c", "(@$a || $b) && $c"],
    ["$c", "@$a ?: $b", "$c && (@$a ?: $b)"],
    ["@$a && $b", "@f() === 1", "@$a && $b && @f() === 1"],
    ["f($x = 1, $a || $b)", "!($a || $b)", "f($x = 1, $a || $b) && !($a || $b)"],
  ])("keeps what %s and %s mean", (outer, inner, joined) => {
    expect(applied("php.joinIf", `i¦f (${outer}) { if (${inner}) { x(); } }`)).toBe(`if (${joined}) { x(); }`);
  });

  it("is a round trip with Split", () => {
    const code = "if ($a == 1) {\n    if ($b) {\n        x();\n    }\n}";
    const joined = applied("php.joinIf", `¦${code}`)!;
    expect(joined).toBe("if ($a == 1 && $b) {\n    x();\n}");
    expect(applied("php.splitIf", joined.replace("&&", "&¦&"))).toBe(code);
  });

  it("keeps what follows the outer if", () => {
    expect(applied("php.joinIf", "i¦f ($a) if ($b) f() ?>\ntail")).toBe("if ($a && $b) f() ?>\ntail");
    expect(applied("php.joinIf", "i¦f ($a) { if ($b) { f(); } } ?>\ntail")).toBe("if ($a && $b) { f(); } ?>\ntail");
    expect(applied("php.joinIf", "i¦f ($a) if ($b) if ($c) f() ?>tail")).toBe("if ($a && $b) if ($c) f() ?>tail");
    expect(applied("php.joinIf", "i¦f ($a) if ($b) f() // c ?>tail")).toBe("if ($a && $b) f() // c ?>tail");
    expect(applied("php.joinIf", "i¦f ($a) if ($b) static $x = 1;")).toBe("if ($a && $b) static $x = 1;");
    expect(ids("i¦f ($a) { if ($b) f() ?><b>t</b><?php }")).not.toContain("php.joinIf");
    expect(ids("i¦f ($a) if ($b) /* c */ f();")).not.toContain("php.joinIf");
  });

  it("leaves else branches and more statements alone", () => {
    expect(ids("i¦f ($a) { if ($b) {} } else {}")).not.toContain("php.joinIf");
    expect(ids("i¦f ($a) { if ($b) {} else {} }")).not.toContain("php.joinIf");
    expect(ids("i¦f ($a) { if ($b) {} c(); }")).not.toContain("php.joinIf");
  });
});

describe("Flip comparison", () => {
  it.each([
    ["null ¦=== $x;", "$x === null;", "Flip '==='"],
    ["$a ¦< $b;", "$b > $a;", "Flip '<' to '>'"],
    ["$a >¦= f();", "f() <= $a;", "Flip '>=' to '<='"],
    ["$x ¦== $y = 5;", "($y = 5) == $x;", "Flip '=='"],
    ["if (count($a) !¦= 0) {}", "if (0 != count($a)) {}", "Flip '!='"],
  ])("%s", (code, result, label) => {
    const view = viewOf(code);
    const row = phpIfStatementIntentions(view).find((i) => i.id === "php.flipComparison");
    expect(row?.label).toBe(label);
    row!.run();
    expect(view.state.doc.toString().slice(PREFIX.length)).toBe(result);
  });

  it.each([
    ["if (@f($a) !¦== false) {}", "if (false !== @f($a)) {}"],
    ["if (@$a['k'] =¦= 1 && $b) {}", "if (1 == @$a['k'] && $b) {}"],
    ["$x = !@$a =¦== $b ? 1 : 2;", "$x = $b === !@$a ? 1 : 2;"],
    ["$x = (int) @$a <¦ 5;", "$x = 5 > (int) @$a;"],
    ["$x = $b || @$a =¦= 1;", "$x = $b || 1 == @$a;"],
    ["$x = clone $a =¦= $b;", "$x = $b == clone $a;"],
    ["$x = new A =¦= $b;", "$x = $b == new A;"],
    ["$x = $a =¦= !$b = 1;", "$x = (!$b = 1) == $a;"],
    ["$x = @($a =¦= $b);", "$x = @($b == $a);"],
  ])("moves an operand with what is in front of it: %s", (before, after) => {
    expect(applied("php.flipComparison", before)).toBe(after);
  });

  it("leaves a comparison alone when its operands go on past what the parser gives it", () => {
    for (const code of [
      "$x = $b . @$a =¦= 1;",
      "$x = $a =¦= @$b && $c;",
      "$x = $a =¦= @$b ? 1 : 2;",
      "$x = $a <¦ @$b === $c;",
      "new A =¦= f();",
    ])
      expect(ids(code)).not.toContain("php.flipComparison");
  });

  it("leaves <=>, two operands with side effects and read-only files alone", () => {
    expect(ids("$a ¦<=> $b;")).toEqual([]);
    expect(ids("f() ¦== g();")).toEqual([]);
    expect(phpIfStatementIntentions(viewOf("$a ¦== $b;", true))).toEqual([]);
  });
});

it("is offered through the PHP semantics", () => {
  const view = viewOf("null ¦=== $x;");
  expect(languageSemantics("php")!.intentions!(view).map((i) => i.id)).toContain("php.flipComparison");
});
