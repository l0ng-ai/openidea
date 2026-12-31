import "./index";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { PHP_SWITCH_MATCH_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { indentUnit } from "@codemirror/language";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { rangeToOffsets } from "../../positions";
import { languageSemantics } from "../index";
import { phpSwitchMatchExtension, phpSwitchMatchIntentions, switchMatches } from "./switchMatch";

const PATH = "/p/switch.php";
const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

const stateOf = (code: string) =>
  completedSyntaxState(EditorState.create({ doc: `<?php\n${code}`, extensions: [support!, indentUnit.of("    ")] }));

/** `code` with its only `switch` replaced, or null when it is not reported. */
function converted(code: string): string | null {
  const state = stateOf(code);
  const found = switchMatches(state);
  if (!found.length) return null;
  expect(found).toHaveLength(1);
  const f = found[0]!;
  return state
    .update({ changes: { from: f.from, to: f.to, insert: f.insert } })
    .state.doc.toString()
    .slice(6);
}

function mount(marked: string, plugin = false) {
  const [before, after] = marked.split("¦") as [string, string];
  const ctx: EditorDocContext = { doc: 4, path: PATH, language: "php", uiMode: "php", readOnly: false };
  const state = completedSyntaxState(
    EditorState.create({
      doc: before + after,
      selection: { anchor: before.length },
      extensions: [lspDoc.of(ctx), support!, ...(plugin ? [phpSwitchMatchExtension()] : [])],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

describe("switchMatches", () => {
  it("turns branches that assign one variable into a match assignment", () => {
    const code = [
      "function f($x) {",
      "    switch ($x) {",
      "        case 1:",
      "            $r = 'a';",
      "            break;",
      "        case 2:",
      "        case 3:",
      "            $r = strtoupper($x);",
      "            break;",
      "        default:",
      "            $r = null;",
      "    }",
      "    return $r;",
      "}",
    ].join("\n");
    expect(converted(code)).toBe(
      [
        "function f($x) {",
        "    $r = match ($x) {",
        "        1 => 'a',",
        "        2, 3 => strtoupper($x),",
        "        default => null,",
        "    };",
        "    return $r;",
        "}",
      ].join("\n"),
    );
  });

  it("turns returning branches into return match, with throw arms and default anywhere", () => {
    const code = "switch ($t) { default: throw new \\LogicException(); case 'a': return 1; case 'b': return 2; }";
    expect(converted(code)).toBe(
      "return match ($t) {\n    default => throw new \\LogicException(),\n    'a' => 1,\n    'b' => 2,\n};",
    );
  });

  it("accepts a property target written two ways and a last branch without break", () => {
    expect(converted("switch (true) { case $a > 1: $this->v = 1; break; default: $this->v=2; }")).toBe(
      "$this->v = match (true) {\n    $a > 1 => 1,\n    default => 2,\n};",
    );
  });

  // `match` would never take these with `===`: preg_match() returns 1, not true.
  it.each([
    ["a call", "preg_match('/a/', $x)", "(bool) preg_match('/a/', $x)"],
    ["a variable", "$x", "(bool) $x"],
    ["a method", "$this->is($x)", "(bool) $this->is($x)"],
    ["a property", "$this->on", "(bool) $this->on"],
    ["an assignment", "$m = f()", "(bool) ($m = f())"],
    ["an operator that gives another type", "$a & 1", "(bool) ($a & 1)"],
    ["??", "$a ?? $b", "(bool) ($a ?? $b)"],
    ["<=>", "$a <=> $b", "(bool) ($a <=> $b)"],
    ["a cast to int", "(int) $x", "(bool) ((int) $x)"],
    ["a negated value under another operator", "!$a . 'x'", "(bool) (!$a . 'x')"],
    ["a namespaced function", "Foo\\is_int($x)", "(bool) Foo\\is_int($x)"],
  ])("casts %s to bool in switch (true)", (_, condition, cast) => {
    expect(converted(`switch (true) { case ${condition}: return 1; default: return 2; }`)).toBe(
      `return match (true) {\n    ${cast} => 1,\n    default => 2,\n};`,
    );
  });

  it.each([
    "$a > 1",
    "$a && $b",
    "$a or $b",
    "$a instanceof B",
    "!$x",
    "(!$x)",
    "isset($x)",
    "empty($x)",
    "\\in_array(1, $x)",
    "IS_INT($x)",
    "(bool) $x",
    "(boolean) $x",
    "true",
    "\\false",
  ])("keeps the boolean %s as it is in switch (true)", (condition) => {
    expect(converted(`switch (true) { case ${condition}: return 1; default: return 2; }`)).toContain(
      `    ${condition} => 1,`,
    );
  });

  it("casts every condition that falls through, and for any boolean subject", () => {
    expect(converted("switch ($a > 1) { case f(): case $b: case $c > 2: return 1; default: return 2; }")).toBe(
      "return match ($a > 1) {\n    (bool) f(), (bool) $b, $c > 2 => 1,\n    default => 2,\n};",
    );
  });

  it("casts the subject when every condition is a boolean", () => {
    expect(converted("switch ($row['on']) { case true: return 1; case FALSE: return 2; default: return 3; }")).toBe(
      "return match ((bool) $row['on']) {\n    true => 1,\n    FALSE => 2,\n    default => 3,\n};",
    );
    expect(converted("switch ($a ?? $b) { case true: return 1; default: return 3; }")).toContain(
      "match ((bool) ($a ?? $b)) {",
    );
  });

  it("drops the cases that share the last branch with default", () => {
    expect(converted("switch (true) { case $a: return 1; case $b: default: return 2; }")).toBe(
      "return match (true) {\n    (bool) $a => 1,\n    default => 2,\n};",
    );
  });

  it("casts nothing when neither side is a boolean", () => {
    expect(converted("switch ($x) { case f(): return 1; default: return 2; }")).toContain("match ($x) {\n    f() =>");
    expect(converted("switch ($x) { default: return 2; }")).toContain("match ($x) {");
  });

  it.each([
    ["no default", "switch ($x) { case 1: $r = 1; break; }"],
    ["different targets", "switch ($x) { case 1: $r = 1; break; default: $s = 2; }"],
    ["assign and return mixed", "switch ($x) { case 1: $r = 1; break; default: return 2; }"],
    ["a fall-through with code", "switch ($x) { case 1: $r = 1; case 2: $r = 2; break; default: $r = 3; }"],
    ["two statements", "switch ($x) { case 1: f(); $r = 1; break; default: $r = 3; }"],
    ["break 2", "switch ($x) { case 1: $r = 1; break 2; default: $r = 3; }"],
    ["a compound assignment", "switch ($x) { case 1: $r .= 'a'; break; default: $r .= 'b'; }"],
    ["a bare return", "switch ($x) { case 1: return; default: return 2; }"],
    ["only throws", "switch ($x) { default: throw new E(); }"],
    ["a comment", "switch ($x) { case 1: $r = 1; break; // one\n default: $r = 3; }"],
    ["the alternative syntax", "switch ($x): case 1: $r = 1; break; default: $r = 2; endswitch;"],
    ["boolean and other conditions", "switch ($x) { case true: return 1; case 2: return 3; default: return 2; }"],
    ["a case next to a default that isn't last", "switch (true) { case $a: default: return 1; case $b: return 2; }"],
    ["a case after such a default", "switch ($x) { default: case 2: return 1; case true: return 2; }"],
    ["an empty last case", "switch ($x) { default: $r = 1; break; case 2: }"],
  ])("leaves %s alone", (_, code) => {
    expect(converted(code)).toBeNull();
  });

  it("needs PHP 8.0", () => {
    useProject.setState({ settings: { languages: { php: { languageLevel: "7.4" } } } as unknown as Settings });
    expect(converted("switch ($x) { case 1: return 1; default: return 2; }")).toBeNull();
  });

  it("compares the text of the assigned key, not only the variables in it", () => {
    const code = (key: string) =>
      `switch ($x) { case 1: $row["new_$k"] = 'a'; break; default: $row["${key}_$k"] = 'b'; }`;
    expect(converted(code("old"))).toBeNull();
    expect(converted(code("new"))).toBe(`$row["new_$k"] = match ($x) {\n    1 => 'a',\n    default => 'b',\n};`);
  });
});

describe("Alt+Enter and the inspection", () => {
  const code = "<?php\nswitch ($x) {\n    case 1: return 'a';\n    default: return 'b';\n}\n";

  it("offers the fix on the header and applies it", () => {
    const view = mount(code.replace("switch ($x)", "switch ($¦x)"));
    const [row] = phpSwitchMatchIntentions(view);
    expect(row).toMatchObject({ id: "php.replaceSwitchWithMatch", label: "Replace 'switch' with 'match'" });
    row!.run();
    expect(view.state.doc.toString()).toBe("<?php\nreturn match ($x) {\n    1 => 'a',\n    default => 'b',\n};\n");
  });

  it("offers nothing inside the branches", () => {
    expect(phpSwitchMatchIntentions(mount(code.replace("return 'a'", "return ¦'a'")))).toEqual([]);
  });

  it("reports the switch keyword and fixes it from the PHP semantics", async () => {
    vi.useFakeTimers();
    const view = mount(`${code}¦`, true);
    await vi.advanceTimersByTimeAsync(500);
    const [d] = diagnosticsFor(PATH);
    expect(d).toMatchObject({ severity: "info", code: PHP_SWITCH_MATCH_INSPECTION });
    expect(d!.message).toBe("'switch' can be replaced with 'match' expression");
    const { from, to } = rangeToOffsets(view.state.doc, d!.range);
    expect(view.state.doc.sliceString(from, to)).toBe("switch");
    expect(languageSemantics("php")!.quickFixes!(view, from, to).map((f) => f.id)).toEqual([
      "php.replaceSwitchWithMatch",
    ]);
  });
});
