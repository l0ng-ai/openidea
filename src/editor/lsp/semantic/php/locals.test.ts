import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { phpLocalRanges } from "./locals";

const php = await languages.find((l) => l.name === "PHP")!.load();

const coloured = (code: string) => {
  const state = EditorState.create({ doc: code, extensions: [php] });
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
  return phpLocalRanges(tree, state.doc, (name) => `rb-${name}`).map((r) => ({
    text: state.doc.sliceString(r.from, r.to),
    className: r.className,
  }));
};

describe("PHP variables coloured from the parse tree", () => {
  it("colours parameters and locals by name, not properties, $this or superglobals", () => {
    const ranges = coloured(`<?php
class A {
  public $prop = 1;
  private static $shared;
  function f(int $a, $b = 2) {
    $c = $a + $this->prop + self::$shared;
    $fn = fn($x) => $x + $c;
    return $_GET['q'] . "$c";
  }
}
`);
    expect(ranges.map((r) => r.text)).toEqual(["$a", "$b", "$c", "$a", "$fn", "$x", "$x", "$c", "$c"]);
    expect(ranges.every((r) => r.className === `rb-${r.text}`)).toBe(true);
  });

  it("colours nothing while Semantic highlighting is off", () => {
    const state = EditorState.create({ doc: "<?php $a = 1;", extensions: [php] });
    expect(phpLocalRanges(ensureSyntaxTree(state, state.doc.length, 5000)!, state.doc, undefined)).toEqual([]);
  });
});
