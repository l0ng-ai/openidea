import "./index";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import { phpShortArrayIntentions, shortArrayChanges } from "./shortArray";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);

/** The state of `code` after `<?php `, with the caret at the `|`. */
function stateOf(code: string, readOnly = false) {
  const source = `<?php ${code}`;
  const caret = source.indexOf("|");
  const state = EditorState.create({
    doc: source.slice(0, caret) + source.slice(caret + 1),
    selection: { anchor: caret },
    extensions: [support!, EditorState.readOnly.of(readOnly)],
  });
  completedSyntaxTree(state);
  return state;
}

/** `code` with the array at the `|` shortened, or null when that isn't offered. */
function shortened(code: string): string | null {
  const state = stateOf(code);
  const changes = shortArrayChanges(state, state.selection.main.head);
  return changes && state.update({ changes }).state.doc.toString().slice("<?php ".length);
}

describe("PHP short array syntax", () => {
  it("replaces the keyword and the parentheses", () => {
    expect(shortened("$a = |array(1, 'k' => 2, ...$y);")).toBe("$a = [1, 'k' => 2, ...$y];");
    expect(shortened("return |array();")).toBe("return [];");
    expect(shortened("$a = |ARRAY (&$x,);")).toBe("$a = [&$x,];");
    expect(shortened("function f(array $a = |array()): array {}")).toBe("function f(array $a = []): array {}");
    expect(shortened("|array($o, 'm')(array_map($f, $a));")).toBe("[$o, 'm'](array_map($f, $a));");
  });

  it("keeps line breaks, comments and the text of strings", () => {
    expect(shortened("$a = |array(\n    'array(1)', // array(2)\n    (3),\n);")).toBe(
      "$a = [\n    'array(1)', // array(2)\n    (3),\n];",
    );
    expect(shortened("$a = |array /* ids */ (1);")).toBe("$a = /* ids */ [1];");
  });

  it("shortens the nested arrays too, but not the ones around", () => {
    expect(shortened("$a = |array(array(), [array(1)], f(array(2)), fn(array $x) => array($x));")).toBe(
      "$a = [[], [[1]], f([2]), fn(array $x) => [$x]];",
    );
    expect(shortened("$a = array(|array(1), array(2));")).toBe("$a = array([1], array(2));");
  });

  it("works around names the parser reports as errors", () => {
    expect(shortened("$a = |array(User::new(), Foo::list(array(1)), f(default: 1), X::match(array(2)));")).toBe(
      "$a = [User::new(), Foo::list([1]), f(default: 1), X::match([2])];",
    );
    expect(shortened("$a = |array(Foo::array(1), function () { Foo::array(array(2)); });")).toBe(
      "$a = [Foo::array(1), function () { Foo::array([2]); }];",
    );
    expect(shortened("$a = |array($x |> f(...), array(1));")).toBe("$a = [$x |> f(...), [1]];");
  });

  it("is offered from the keyword to the opening parenthesis", () => {
    expect(shortened("$a = arr|ay(1);")).toBe("$a = [1];");
    expect(shortened("$a = array|(1);")).toBe("$a = [1];");
    expect(shortened("$a = array(|1);")).toBe("$a = [1];");
    expect(shortened("$a = array(1|);")).toBeNull();
    expect(shortened("$a =| array(1);")).toBeNull();
    expect(shortened("$a = array(f(|1));")).toBeNull();
  });

  it("is not offered on anything but an array literal", () => {
    for (const code of [
      "$a = |[1];",
      "$a = (|array) $b;",
      "function f(|array $a) {}",
      "|list($a) = $b;",
      "|array_map($f, $a);",
      "$o->|array(1);",
      "$o?->|array(1);",
      "Foo::|array(1);",
      "Foo::\n    |array(1);",
      "Foo::/* c */|array(1);",
      "Foo:: // c\n  # d\n  |array(1);",
      "$a = Foo::|array(1);",
      "f(|array: 1);",
      "f(|array: array(1));",
      "class A { function |array($a) {} }",
      "$a = 'arr|ay(1)';",
      "// arr|ay(1)",
    ]) {
      expect(shortened(code), code).toBeNull();
    }
  });

  it("is not offered while the literal is incomplete", () => {
    expect(shortened("$a = |array(1, 2;")).toBeNull();
    expect(shortened("$a = |array(1 2);")).toBeNull();
    expect(shortened("$a = |array(1, array(2);\n$b = array(3));")).toBeNull();
    expect(shortened("$a = |array(array(1);")).toBeNull();
  });

  it("is a PHP intention that works on the text at the time it runs", () => {
    const view = new EditorView({ state: stateOf("$a = arr|ay(1);") });
    const intentions = languageSemantics("php")!.intentions!(view);
    expect(intentions.map((i) => i.label)).toEqual(["Convert to short array syntax"]);
    view.dispatch({ changes: { from: 6, insert: "$b = 2; " } });
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe("<?php $b = 2; $a = [1];");
    expect(view.state.selection.main.head).toBe("<?php $b = 2; $a = ".length);
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    expect(phpShortArrayIntentions(view)).toEqual([]);
    view.destroy();
  });

  it("is not offered in a read-only editor", () => {
    const view = new EditorView({ state: stateOf("$a = |array(1);", true) });
    expect(phpShortArrayIntentions(view)).toEqual([]);
    view.destroy();
  });
});
