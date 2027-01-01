import "./index";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { semanticRanges } from "../index";

const php = await languages.find((l) => l.name === "PHP")!.load();

const coloured = (code: string, rainbow = true) => {
  const state = EditorState.create({ doc: code, extensions: [php] });
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
  return semanticRanges(state.doc, { data: [], tokenTypes: [], tokenModifiers: [] }, rainbow, "php", tree)
    .filter((r) => r.className.includes("cm-sem-rainbow-"))
    .map((r) => ({ text: state.doc.sliceString(r.from, r.to), className: r.className }));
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
    expect(ranges[0]!.className.split(" ").at(-1)).toBe(ranges[3]!.className);
  });

  it("colours nothing while Semantic highlighting is off", () => {
    expect(coloured("<?php $a = 1;", false)).toEqual([]);
  });
});
