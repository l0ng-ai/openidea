import "./index";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import { phpShortListIntentions, shortListChanges } from "./shortList";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const OPEN = "<?php ";

/** The state of `code` after `<?php `, with the caret at the `|`. */
function stateOf(code: string, readOnly = false) {
  const caret = OPEN.length + code.indexOf("|");
  return completedSyntaxState(
    EditorState.create({
      doc: OPEN + code.replace("|", ""),
      selection: { anchor: caret },
      extensions: [support!, EditorState.readOnly.of(readOnly)],
    }),
  );
}

/** `code` with the list syntax at the `|` converted, or null when that isn't offered. */
function converted(code: string): string | null {
  const state = stateOf(code);
  const found = shortListChanges(state, state.selection.main.head);
  return found && state.update({ changes: found.changes }).state.doc.toString().slice(OPEN.length);
}

describe("PHP list syntax", () => {
  it("turns list() destructuring into short syntax and back", () => {
    expect(converted("|list($a, $b) = $x;")).toBe("[$a, $b] = $x;");
    expect(converted("|[$a, $b] = $x;")).toBe("list($a, $b) = $x;");
    expect(converted("$a = |list($b) = $x;")).toBe("$a = [$b] = $x;");
    expect(converted("$a = |[$b] = $x;")).toBe("$a = list($b) = $x;");
    expect(converted("$a = list(|$b) = $x;")).toBe("$a = [$b] = $x;");
    expect(converted("$a = |list ($b) = $x;")).toBe("$a = [$b] = $x;");
    expect(converted("|LIST($a, $b) = $x;")).toBe("[$a, $b] = $x;");
    expect(converted("|List ($a) = $x;")).toBe("[$a] = $x;");
  });

  it("keeps keys, references, trailing commas and skipped slots", () => {
    expect(converted("|list('a' => $a, 'b' => $b) = $x;")).toBe("['a' => $a, 'b' => $b] = $x;");
    expect(converted("|['a' => $a, 'b' => $b] = $x;")).toBe("list('a' => $a, 'b' => $b) = $x;");
    expect(converted("|list(&$a, &$b) = $x;")).toBe("[&$a, &$b] = $x;");
    expect(converted("|[&$a, &$b] = $x;")).toBe("list(&$a, &$b) = $x;");
    expect(converted("|['a' => &$a] = $x;")).toBe("list('a' => &$a) = $x;");
    expect(converted("|list($a, $b,) = $x;")).toBe("[$a, $b,] = $x;");
    expect(converted("|[$a, $b,] = $x;")).toBe("list($a, $b,) = $x;");
    expect(converted("|list(, $b) = $x;")).toBe("[, $b] = $x;");
    expect(converted("|[, $b] = $x;")).toBe("list(, $b) = $x;");
  });

  it("handles references the parser wraps in a recovery array", () => {
    expect(converted("|list($a, &$b, &$c, $d) = $x;")).toBe("[$a, &$b, &$c, $d] = $x;");
    expect(converted("|list(&$a, &$b, [$c]) = $x;")).toBe("[&$a, &$b, [$c]] = $x;");
    expect(converted("|list(&$a, &$b, list($c)) = $x;")).toBe("[&$a, &$b, [$c]] = $x;");
    expect(converted("|list(&$a, &$b, 'k' => $c) = $x;")).toBe("[&$a, &$b, 'k' => $c] = $x;");
    expect(converted("foreach ($xs as |list(&$a, &$b)) {}")).toBe("foreach ($xs as [&$a, &$b]) {}");
    expect(converted("|list(&$a, &$b, $c 2) = $x;")).toBeNull();
    expect(converted("|list(&$a, &$b, [$c 2]) = $x;")).toBeNull();
  });

  it("converts nested patterns together with the outer one", () => {
    expect(converted("|list($a, list($b, $c)) = $x;")).toBe("[$a, [$b, $c]] = $x;");
    expect(converted("|[$a, [$b, $c]] = $x;")).toBe("list($a, list($b, $c)) = $x;");
    expect(converted("|list('a' => list($b)) = $x;")).toBe("['a' => [$b]] = $x;");
    expect(converted("|['a' => [$b]] = $x;")).toBe("list('a' => list($b)) = $x;");
    expect(converted("|list($a, [$b, list($c)]) = $x;")).toBe("[$a, [$b, [$c]]] = $x;");
    expect(converted("|[$a, list($b, [$c])] = $x;")).toBe("list($a, list($b, list($c))) = $x;");
  });

  it("converts the whole target from a nested pattern, since PHP rejects mixed syntax", () => {
    expect(converted("list($a, |list($b, $c)) = $x;")).toBe("[$a, [$b, $c]] = $x;");
    expect(converted("[$a, |[$b, $c]] = $x;")).toBe("list($a, list($b, $c)) = $x;");
    expect(converted("list(list($a), list($b, |list($c))) = $x;")).toBe("[[$a], [$b, [$c]]] = $x;");
    expect(converted("['a' => |['b' => $b], 'c' => [$c]] = $x;")).toBe(
      "list('a' => list('b' => $b), 'c' => list($c)) = $x;",
    );
    expect(converted("foreach ($xs as $k => list($a, |list($b))) {}")).toBe("foreach ($xs as $k => [$a, [$b]]) {}");
    expect(converted("foreach ($xs as [$a, |[$b]]) {}")).toBe("foreach ($xs as list($a, list($b))) {}");
    // Another assignment in the chain has its own target.
    expect(converted("list($z) = list($a, |list($b)) = $x;")).toBe("list($z) = [$a, [$b]] = $x;");
    expect(converted("[$a, |[$b]] = [$x, [$y]];")).toBe("list($a, list($b)) = [$x, [$y]];");
  });

  it("makes a target that already mixes both syntaxes uniform", () => {
    expect(converted("list($a, |[$b]) = $x;")).toBe("list($a, list($b)) = $x;");
    expect(converted("[$a, |list($b)] = $x;")).toBe("[$a, [$b]] = $x;");
  });

  it("is not offered on a nested pattern while the outer one is incomplete", () => {
    expect(converted("list($a 2, |list($b)) = $x;")).toBeNull();
    expect(converted("[$a 2, |[$b]] = $x;")).toBeNull();
  });

  it("keeps multiline layout and comments", () => {
    expect(converted("|list(\n    'a' => $a, // first\n    $b,\n) = $x;")).toBe(
      "[\n    'a' => $a, // first\n    $b,\n] = $x;",
    );
    expect(converted("|[\n    'a' => $a, // first\n    $b,\n] = $x;")).toBe(
      "list(\n    'a' => $a, // first\n    $b,\n) = $x;",
    );
    expect(converted("$a = |list /* ids */ ($b) = $x;")).toBe("$a = /* ids */ [$b] = $x;");
    expect(converted("$a = |list // ids\n($b) = $x;")).toBe("$a = // ids\n[$b] = $x;");
    expect(converted("|list(/* ids */ $a, $b /* end */) = $x;")).toBe("[/* ids */ $a, $b /* end */] = $x;");
    expect(converted("|[/* ids */ $a, $b /* end */] = $x;")).toBe("list(/* ids */ $a, $b /* end */) = $x;");
  });

  it("works on foreach targets, directly and keyed", () => {
    expect(converted("foreach ($xs as |list($a, $b)) {}")).toBe("foreach ($xs as [$a, $b]) {}");
    expect(converted("foreach ($xs as |[$a, $b]) {}")).toBe("foreach ($xs as list($a, $b)) {}");
    expect(converted("foreach ($xs as $k => |list($a, $b)) {}")).toBe("foreach ($xs as $k => [$a, $b]) {}");
    expect(converted("foreach ($xs as $k => |[$a, $b]) {}")).toBe("foreach ($xs as $k => list($a, $b)) {}");
    expect(converted("foreach ($xs as $k => |list($a, list($b))) {}")).toBe("foreach ($xs as $k => [$a, [$b]]) {}");
    expect(converted("foreach ($xs as $k => |[$a, [$b]]) {}")).toBe("foreach ($xs as $k => list($a, list($b))) {}");
  });

  it("is offered from the keyword to the opening parenthesis and around the opening bracket", () => {
    expect(converted("$a = |list($b) = $x;")).toBe("$a = [$b] = $x;");
    expect(converted("$a = l|ist($b) = $x;")).toBe("$a = [$b] = $x;");
    expect(converted("$a = list|($b) = $x;")).toBe("$a = [$b] = $x;");
    expect(converted("$a = list(|$b) = $x;")).toBe("$a = [$b] = $x;");
    expect(converted("$a = list |($b) = $x;")).toBe("$a = [$b] = $x;");
    expect(converted("$a = list($|b) = $x;")).toBeNull();
    expect(converted("$a = list($b|) = $x;")).toBeNull();
    expect(converted("$a =| list($b) = $x;")).toBeNull();
    expect(converted("$a = |[$b] = $x;")).toBe("$a = list($b) = $x;");
    expect(converted("$a = [|$b] = $x;")).toBe("$a = list($b) = $x;");
    expect(converted("$a = [| $b] = $x;")).toBe("$a = list( $b) = $x;");
    expect(converted("$a = [ $|b] = $x;")).toBeNull();
    expect(converted("$a = [$b|] = $x;")).toBeNull();
    expect(converted("$a =| [$b] = $x;")).toBeNull();
  });

  it("is not offered on ordinary array literals or list() expressions", () => {
    for (const code of [
      "$a = |[1, 2];",
      "$a = [|1, 2];",
      "return |[$a];",
      "foo(|[$a]);",
      "$a = [|[$b]];",
      "$a = |list($b);",
      "$a = list(|$b);",
      "|list($a);",
      "echo |list($a);",
      "foo(|list($a));",
      "$a = |list($b) + $c;",
      "|list($a) == $x;",
      "|list($a) .= $x;",
      "|list($a) += $x;",
      "|list($a) ??= $x;",
      "|[$a];",
      "echo |[$a];",
      "foo(|[$a]);",
      "$a = |[$b] + $c;",
      "|[$a] == $x;",
      "|[$a] .= $x;",
      "|[$a] += $x;",
      "$a = fn() => |[$b];",
      "function f($a = |[$b]) {}",
      "class A { public $p = |[$a]; }",
      "foreach (|[$a] as $b) {}",
      "foreach (|list($a) as $b) {}",
      "foreach ($xs as |list($a) => $b) {}",
      "$a = [|list($b)];",
      "$a = array(|list($b));",
      "$a = array(|[$b]);",
      "|list($a)[0] = $x;",
      "|[$a][0] = $x;",
    ]) {
      expect(converted(code), code).toBeNull();
    }
  });

  it("is not offered on names the parser reports as list()", () => {
    for (const code of [
      "Foo::|list($a);",
      "$a = Foo::|list($b);",
      "$a = Foo::|list($b) = $c;",
      "$o->|list($a);",
      "$o?->|list($a);",
      "\\|list($a);",
      "function |list($a) {}",
      "new |list($a);",
      "Foo::\n    |list($a);",
      "Foo::/* c */|list($a);",
      "Foo:: // c\n  # d\n  |list($a);",
      "$o-> /* c */ |list($a);",
      "|mylist($a);",
      "|enum_list($a);",
    ]) {
      expect(converted(code), code).toBeNull();
    }
  });

  it("is not offered while the destructuring is incomplete", () => {
    expect(converted("|list($a 2) = $x;")).toBeNull();
    expect(converted("|list($a, list($b 2)) = $x;")).toBeNull();
    expect(converted("|[$a, $b 2] = $x;")).toBeNull();
    expect(converted("$a = |list($b, $c;")).toBeNull();
    expect(converted("foreach ($xs as |[$a, $b)) {}")).toBeNull();
  });

  it("is registered as a PHP intention in both directions", () => {
    const forward = new EditorView({ state: stateOf("|list($a) = $x;") });
    expect(languageSemantics("php")!.intentions!(forward).map((i) => [i.id, i.label])).toEqual([
      ["php.shortList", "Convert to short list syntax"],
    ]);
    forward.destroy();
    const reverse = new EditorView({ state: stateOf("|[$a] = $x;") });
    expect(languageSemantics("php")!.intentions!(reverse).map((i) => [i.id, i.label])).toEqual([
      ["php.traditionalList", "Convert to traditional list syntax"],
    ]);
    reverse.destroy();
  });

  it("is a PHP intention that works on the text at the time it runs", () => {
    const view = new EditorView({ state: stateOf("$a = |list($b) = $x;") });
    const intentions = languageSemantics("php")!.intentions!(view);
    expect(intentions.map((i) => i.label)).toEqual(["Convert to short list syntax"]);
    view.dispatch({ changes: { from: OPEN.length, insert: "$c = 2; " } });
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe("<?php $c = 2; $a = [$b] = $x;");
    expect(view.state.selection.main.head).toBe("<?php $c = 2; $a = ".length);
    // The caret is on the bracket now: a stale "to short list" must not turn it back.
    expect(phpShortListIntentions(view).map((i) => i.label)).toEqual(["Convert to traditional list syntax"]);
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe("<?php $c = 2; $a = [$b] = $x;");
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    expect(phpShortListIntentions(view)).toEqual([]);
    view.destroy();
  });

  it("offers short list syntax only at PHP 7.1 or later", () => {
    const before = useProject.getState().settings;
    const labels = (code: string, languageLevel: string) => {
      useProject.setState({ settings: { languages: { php: { languageLevel } } } as typeof before });
      const view = new EditorView({ state: stateOf(code) });
      const found = phpShortListIntentions(view).map((i) => i.label);
      view.destroy();
      return found;
    };
    try {
      expect(labels("|list($a) = $x;", "7.0")).toEqual([]);
      expect(labels("|list($a) = $x;", "5.6")).toEqual([]);
      expect(labels("|list($a) = $x;", "7.1")).toEqual(["Convert to short list syntax"]);
      expect(labels("|list($a) = $x;", "8.2")).toEqual(["Convert to short list syntax"]);
      expect(labels("|list($a) = $x;", "")).toEqual(["Convert to short list syntax"]);
      expect(labels("|[$a] = $x;", "7.0")).toEqual(["Convert to traditional list syntax"]);
      expect(labels("|[$a] = $x;", "5.6")).toEqual(["Convert to traditional list syntax"]);
    } finally {
      useProject.setState({ settings: before });
    }
  });

  it("is not offered in a read-only editor", () => {
    const forward = new EditorView({ state: stateOf("|list($a) = $x;", true) });
    expect(phpShortListIntentions(forward)).toEqual([]);
    forward.destroy();
    const reverse = new EditorView({ state: stateOf("|[$a] = $x;", true) });
    expect(phpShortListIntentions(reverse)).toEqual([]);
    reverse.destroy();
  });

  it("is not offered for a selection", () => {
    const view = new EditorView({ state: stateOf("|list($a) = $x;") });
    view.dispatch({ selection: { anchor: OPEN.length, head: OPEN.length + 4 } });
    expect(phpShortListIntentions(view)).toEqual([]);
    view.destroy();
  });
});
