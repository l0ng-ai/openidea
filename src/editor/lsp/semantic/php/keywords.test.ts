import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { languages } from "@codemirror/language-data";
import { phpMissingKeywords } from "./keywords";

const php = await languages.find((l) => l.name === "PHP")!.load();

/** The keywords for the word being typed before `|`, in a function's body. */
function missing(body: string): string {
  const doc = `<?php\nfunction run($a) {\n${body}\n}\n`;
  const caret = doc.indexOf("|");
  const state = EditorState.create({ doc: doc.replace("|", ""), extensions: [php] });
  let from = caret;
  while (/\w/.test(state.sliceDoc(from - 1, from))) from--;
  return phpMissingKeywords(state, from).join(" ");
}

describe("PHP keywords the server does not list", () => {
  it.each([
    "switch ($a) { | }",
    "switch ($a) { ca| }",
    "switch ($a) {\n  case 1:\n    break;\n  cas|\n}",
    "switch ($a) { case 1: if ($b) { x(); } def| }",
    "switch ($a) { case 1: /* fall through */ def| }",
    "switch ($a) { case 1: // first\n  def| }",
    "switch ($a): case 1: break; def| endswitch;",
  ])("offers case and default in %s", (body) => expect(missing(body)).toBe("case default"));

  it.each(["try { a(); } |", "try { } ca|", "try { } catch (E $e) { } fin|", "try { } ca| $z = 1;"])(
    "offers catch and finally in %s",
    (body) => expect(missing(body)).toBe("catch finally"),
  );

  it.each(["$x = $a inst|;", "if ($a inst|) { }", "return f($a) inst|;", "$x = $a[0] inst|;", "$x = $a->b inst|;"])(
    "offers instanceof in %s",
    (body) => expect(missing(body)).toBe("instanceof"),
  );

  it.each([
    "ca|",
    "foo(); ca|",
    "$x = ca|",
    "switch ($a) { case ca|: }",
    "switch ($a) { case 1: if ($b) { ca| } }",
    "switch ($a) { case 1: $f = function () { ca| }; }",
    "switch ($a) { } ca|",
    "try { ca| }",
    "try { } finally { } ca|",
    "if ($a) { } ca|",
    "if ($a) inst|",
    "$a->inst|",
    'echo "in $a inst|";',
    "// try { } ca|",
    "/* try { } ca| */",
    "$x = <<<T\n  $a inst|\n  T;",
    "class A ex|",
    "new A inst|",
    "function f() inst|",
    "function f($a inst|",
    "global $a inst|",
    "try { } catch (E $e inst|",
    "enum A { ca| }",
  ])("offers none in %s", (body) => expect(missing(body)).toBe(""));
});
