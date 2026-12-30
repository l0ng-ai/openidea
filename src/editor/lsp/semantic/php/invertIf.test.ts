import "./index";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import { invertIfChanges, phpInvertIfIntentions } from "./invertIf";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);

/** The state of `code` after `<?php `, with the caret at the `¦`. */
function stateOf(code: string, readOnly = false) {
  const source = `<?php ${code}`;
  const caret = source.indexOf("¦");
  return completedSyntaxState(
    EditorState.create({
      doc: source.slice(0, caret) + source.slice(caret + 1),
      selection: { anchor: caret },
      extensions: [support!, EditorState.readOnly.of(readOnly)],
    }),
  );
}

/** `code` with the `if` at the `¦` inverted, or null when that isn't offered. */
function inverted(code: string): string | null {
  const state = stateOf(code);
  const invert = invertIfChanges(state, state.selection.main.head);
  return invert && state.update({ changes: invert.changes }).state.doc.toString().slice("<?php ".length);
}

/** The condition that `condition` turns into. */
function opposite(condition: string) {
  const out = inverted(`¦if (${condition}) { a(); } else { b(); }`);
  if (out === null) return null;
  const [, result] = /^if \(([^]*)\) \{ b\(\); \} else \{ a\(\); \}$/.exec(out) ?? [];
  expect(result, out).toBeDefined();
  return result;
}

describe("PHP Invert if statement", () => {
  it("swaps the branches with the comments and strings in them", () => {
    expect(inverted("¦if ($ok) { // yes\n    a('}');\n} else {\n    b(<<<X\n  }\n  X);\n} // end if\nc();")).toBe(
      "if (!$ok) {\n    b(<<<X\n  }\n  X);\n} else { // yes\n    a('}');\n} // end if\nc();",
    );
  });

  it.each([
    ["$ok", "!$ok"],
    ["!$ok", "$ok"],
    ["! $ok", "$ok"],
    ["!!$ok", "!$ok"],
    ["!($a < $b)", "$a < $b"],
    ["true", "false"],
    ["FALSE", "TRUE"],
    ["$a === null", "$a !== null"],
    ["$a != 1", "$a == 1"],
    ["$a <> 1", "$a == 1"],
    ["$a < $b", "!($a < $b)"],
    ["$a <=> $b", "!($a <=> $b)"],
    ["$a instanceof B", "!$a instanceof B"],
    ["!$a instanceof B", "$a instanceof B"],
    ["$row = next_row()", "!($row = next_row())"],
    ["!$row = next_row()", "$row = next_row()"],
    ["$a ?? false", "!($a ?? false)"],
    ["$a ?: $b", "!($a ?: $b)"],
    ["$a xor $b", "!($a xor $b)"],
    ["~$a", "!(~$a)"],
    ["(bool) $a", "!(bool) $a"],
    ["isset($a['x'], $b)", "!isset($a['x'], $b)"],
    ["$this->a?->b()[0]", "!$this->a?->b()[0]"],
    ["Foo::$bar", "!Foo::$bar"],
    ["\\App\\DEBUG", "!\\App\\DEBUG"],
    ["@f()", "!(@f())"],
    ["($a === $b)", "($a !== $b)"],
  ])("negates %s", (condition, expected) => {
    expect(opposite(condition)).toBe(expected);
  });

  it.each([
    ["$a && !$b", "!$a || $b"],
    ["$a || $b || $c", "!$a && !$b && !$c"],
    ["$a && $b || $c", "(!$a || !$b) && !$c"],
    ["$a || $b && $c", "!$a && (!$b || !$c)"],
    ["($a || $b) && $c", "(!$a && !$b) || !$c"],
    ["$a and $b or $c", "(!$a or !$b) and !$c"],
    ["$a && $b OR $c", "!$a || !$b AND !$c"],
    ["$a || $b and $c", "!$a && !$b or !$c"],
    ["$a !== null && ($b = $a->f()) !== null", "$a === null || ($b = $a->f()) === null"],
    ["$a && $b = f()", "!$a || !($b = f())"],
    ["!$a == $b && $c", "!$a != $b || !$c"],
    ["!($a ?? $b) && $c", "($a ?? $b) || !$c"],
    ["$a // first\n  && $b # second\n", "!$a // first\n  || !$b # second\n"],
    ["!($a // why\n)", "($a // why\n)"],
    ["!/* why */($a)", "/* why */($a)"],
    ["$a and!isset($b)", "!$a or isset($b)"],
    ["$a OR!\\f()", "!$a AND \\f()"],
  ])("applies De Morgan's laws to %s", (condition, expected) => {
    expect(opposite(condition)).toBe(expected);
  });

  it("inverts the last elseif on its own", () => {
    expect(inverted("if ($a) { x(); } else¦if ($b) { y(); } else { z(); }")).toBe(
      "if ($a) { x(); } elseif (!$b) { z(); } else { y(); }",
    );
    expect(inverted("if ($a) { x(); } else ¦if ($b) { y(); } else { z(); }")).toBe(
      "if ($a) { x(); } else if (!$b) { z(); } else { y(); }",
    );
  });

  it("inverts the alternative syntax", () => {
    expect(inverted("¦if ($a): ?>\n<b><?= $a ?></b>\n<?php else: ?>\n<i></i>\n<?php endif; ?>")).toBe(
      "if (!$a): ?>\n<i></i>\n<?php else: ?>\n<b><?= $a ?></b>\n<?php endif; ?>",
    );
    expect(inverted("¦if ($a): ?>b<?php else:x();endif;")).toBe("if (!$a):x(); else: ?>b<?php endif;");
    expect(inverted("¦if ($a): x(); else: if ($b) y(); else z(); endif;")).toBe(
      "if (!$a): if ($b) y(); else z(); else: x(); endif;",
    );
  });

  it("inverts branches without braces", () => {
    expect(inverted("¦if ($a)\n    return 1;\nelse\n    throw new E();")).toBe(
      "if (!$a)\n    throw new E();\nelse\n    return 1;",
    );
    expect(inverted("¦if ($a)$b();else$c();")).toBe("if (!$a)$c();else $b();");
    expect(inverted("¦if ($a)été();else$b();")).toBe("if (!$a)$b();else été();");
  });

  it("is not offered when a branch can't be moved as it is", () => {
    for (const code of [
      "¦if ($a) { x(); }",
      "¦if ($a) { x(); } elseif ($b) { y(); } else { z(); }",
      "¦if ($a) { x(); } else if ($b) { y(); } else { z(); }",
      "¦if ($a) x(); else { y(); }",
      "¦if ($a) x(); else foreach ($b as $c) if ($c) y();",
      "¦if ($a) echo 1; else echo 2 ?>",
      // The inner `if` would take the `else`.
      "¦if ($a): x(); else: if ($b) { y(); } endif;",
      "¦if ($a): x(); else: foreach ($b as $c) if ($c) y(); endif;",
      "¦if ($a): x(); else: if ($b) y(); else if ($c) z(); endif;",
    ])
      expect(inverted(code), code).toBeNull();
  });

  it("is not offered when a comment next to a branch would end up at the other one", () => {
    for (const code of [
      "¦if ($a) { x(); } // cached\nelse { y(); }",
      "¦if ($a) // cached\n{ x(); } else { y(); }",
      "¦if ($a) return 1; else return 2; # computed",
      "¦if ($a): x(); else: y(); // computed\nendif;",
      "¦if ($a): x(); else:\n  y();\n  // about y\nendif;",
      "¦if ($a): x(); else:\n  /* nothing to do */\nendif;",
    ])
      expect(inverted(code), code).toBeNull();
  });

  it("is offered from the keyword to the end of the condition", () => {
    for (const code of ["i¦f ($a) {} else {}", "if ($a¦) {} else {}", "if ($a)¦ {} else {}", "if ($a)¦{} else {}"])
      expect(inverted(code), code).not.toBeNull();
    for (const code of [
      "if ($a) {¦} else {}",
      "if ($a) {} el¦se {}",
      "if ($a) { x¦(); } else {}",
      "if (f(function () { return 1¦; })) {} else {}",
      "if ($a): x¦(); else: endif;",
    ])
      expect(inverted(code), code).toBeNull();
  });

  it("is not offered on broken code or where the grammar groups the condition differently than PHP", () => {
    for (const code of ["¦if ($a {} else {}", "¦if () {} else {}", "¦if ($a &&) {} else {}", "¦if ($a) {} else {"])
      expect(inverted(code), code).toBeNull();
    for (const condition of [
      "@$a && $b",
      "new A && $b",
      "$a || clone $b && $c",
      "!@$a['x'] || $b",
      "!print $a and $b",
      "!yield $a OR $b",
      "yield $k => $a === $b",
      "!yield $k => $a && $b",
    ])
      expect(opposite(condition), condition).toBeNull();
    expect(opposite("yield $a and $b")).toBe("!(yield $a and $b)");
    expect(opposite("(yield $a) && $b")).toBe("!(yield $a) || !$b");
    expect(opposite("(@$a) && new A()")).toBe("!(@$a) || !(new A())");
  });

  it("works around names the parser reports as errors in a branch", () => {
    expect(inverted("¦if ($a) { Foo::list(); f(default: 1); } else { y(); }")).toBe(
      "if (!$a) { y(); } else { Foo::list(); f(default: 1); }",
    );
  });

  it("is a PHP intention that works on the text at the time it runs", () => {
    const view = new EditorView({ state: stateOf("if (!($a))¦ { x(); } else {}") });
    const intentions = languageSemantics("php")!.intentions!(view);
    expect(intentions.map((i) => i.label)).toEqual(["Invert if statement", "Remove braces from 'if' statement"]);
    view.dispatch({ changes: { from: 6, insert: "$b = 2; " } });
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe("<?php $b = 2; if ($a) {} else { x(); }");
    expect(view.state.selection.main.head).toBe("<?php $b = 2; if ($a)".length);
    view.dispatch({ changes: { from: 6, to: view.state.doc.length, insert: "x();" } });
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe("<?php x();");
    view.destroy();
  });

  it("is not offered with a selection or in a read-only editor", () => {
    const readOnly = new EditorView({ state: stateOf("¦if ($a) {} else {}", true) });
    expect(phpInvertIfIntentions(readOnly)).toEqual([]);
    readOnly.destroy();
    const view = new EditorView({ state: stateOf("¦if ($a) {} else {}") });
    expect(phpInvertIfIntentions(view)).toHaveLength(1);
    view.dispatch({ selection: { anchor: 6, head: 8 } });
    expect(phpInvertIfIntentions(view)).toEqual([]);
    view.destroy();
  });
});
