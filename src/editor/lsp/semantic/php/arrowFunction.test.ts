import "./index";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { indentUnit, syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { useProject } from "@/platform/project";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import { arrowFunctionChanges, phpArrowFunctionIntentions } from "./arrowFunction";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const OPEN = "<?php ";

/** `code` with the caret at `|`; a `|` of PHP itself is written `¦`. */
function stateOf(code: string, readOnly = false) {
  const caret = OPEN.length + code.indexOf("|");
  const state = EditorState.create({
    doc: OPEN + code.replace("|", "").replaceAll("¦", "|"),
    selection: { anchor: caret },
    extensions: [support!, indentUnit.of("    "), EditorState.readOnly.of(readOnly)],
  });
  completedSyntaxTree(state);
  return state;
}

function converted(code: string): string | null {
  const state = stateOf(code);
  const found = arrowFunctionChanges(state, state.selection.main.head);
  return found && state.update({ changes: found.changes }).state.doc.toString().slice(OPEN.length);
}

/** The `use` list written for the arrow function at the caret: empty without one, null when not converted. */
function uses(code: string): string | null {
  const text = converted(code);
  return text && (/\) use \(([^()]*)\)[^{]* \{\n/.exec(text.slice(code.indexOf("|")))?.[1] ?? "");
}

/** `closure` becomes `arrow` and `arrow` becomes `closure` again. */
function bothWays(closure: string, arrow: string) {
  expect(converted(closure.replace(/function/, "|function"))).toBe(arrow.replaceAll("¦", "|"));
  expect(converted(arrow.replace(/fn/, "|fn"))).toBe(closure.replaceAll("¦", "|"));
}

describe("PHP closure to arrow function and back", () => {
  it("keeps parameters, return type, static, by-reference return and captured variables", () => {
    bothWays("$f = function ($x) {\n    return $x + 1;\n};", "$f = fn($x) => $x + 1;");
    bothWays(
      "$a = $b = 1;\n$f = static function &(A¦B $x, int ...$r) use ($a, $b): ?int {\n    return $a + $x + $b;\n};",
      "$a = $b = 1;\n$f = static fn&(A¦B $x, int ...$r): ?int => $a + $x + $b;",
    );
  });

  it("converts a closure on one line and drops an unused capture", () => {
    expect(converted("array_map(|function ($x) use ($y, $z,) { return $x * $y; }, $l);")).toBe(
      "array_map(fn($x) => $x * $y, $l);",
    );
    expect(converted("$f = FUNCTION|($x){return($x);};")).toBe("$f = fn($x) => ($x);");
  });

  it("works from anywhere in the header, on the innermost function", () => {
    const code = "$f = function ($x) { return function ($y) use ($x) { return $x . $y; }; };";
    expect(converted(code.replace("($x) {", "($x) |{"))).toBe(
      "$f = fn($x) => function ($y) use ($x) { return $x . $y; };",
    );
    expect(converted(code.replace("use", "u|se"))).toBe("$f = function ($x) { return fn($y) => $x . $y; };");
    expect(converted(code.replace("$x . $y", "$x |. $y"))).toBeNull();
    expect(converted("$f = fn($x) => $x |+ 1;")).toBeNull();
  });

  it("moves the lines of a longer expression with it, leaving the text of strings alone", () => {
    const closure = [
      "",
      "    $q = f(function ($x) {",
      "        return $x",
      "            ->a('",
      "        text')",
      "",
      "            ->b();",
      "    });",
    ].join("\n");
    const arrow = ["", "    $q = f(fn($x) => $x", "        ->a('", "        text')", "", "        ->b());"].join("\n");
    bothWays(closure, arrow);
  });

  it("leaves the HTML a nested closure prints alone", () => {
    expect(converted("$f = |fn() => [1, function () { ?>\n<b>\n<?php }];")).toContain("?>\n<b>\n<?php }];\n};");
  });

  it("does not indent an expression that already has lines of its own", () => {
    expect(converted("$f = |fn($x) =>\n    $x\n        ->a();")).toBe(
      "$f = function ($x) {\n    return $x\n        ->a();\n};",
    );
  });

  it("captures only variables of the code around the arrow function", () => {
    // `$m` is set by the call itself; capturing it would warn about an undefined variable.
    expect(uses("function g($n) { return |fn($l) => preg_match('/x/', $l, $m) ? $m[$n] : null; }")).toBe("$n");
    expect(uses("function g($a) { return |fn() => $a . $this->x . $_GET['a'] . A::$s; }")).toBe("$a");
    expect(uses("class A { function g($a) { return |fn() => $a; } }")).toBe("$a");
    expect(uses("function g() { return fn($a) => |fn($b) => $a + $b; }")).toBe("$a");
    expect(uses("$f = function ($a) use ($c) { return |fn() => $a + $c + $d; }; $d = 1;")).toBe("$a, $c");
    expect(uses("$m = 'a'; $n = 'b'; $f = |fn($x) => A::$m($x) + A::$n;")).toBe("$m");
  });

  it("captures variables reached through a static member or a name in capitals", () => {
    expect(uses("function g($o, $p) { return |fn() => $o::$$p; }")).toBe("$o, $p");
    expect(uses("function g($_DB) { return |fn() => <<<X\n $_DB\nX; }")).toBe("$_DB");
    expect(uses("function g() { $x = \"${_GET['a']}\"; return |fn() => \"${_GET['a']}\"; }")).toBe("");
  });

  it("captures no variable that is set only after the arrow function", () => {
    expect(uses("function g() { $x = f(|fn() => $x); }")).toBe("");
    expect(uses("function g() { [$x, $y] = [|fn() => $x, 1]; }")).toBe("");
    expect(uses("function g() { $x = f($y = 1, |fn() => $y); }")).toBe("$y");
    expect(uses("function g($i) { $x[$i] = |fn() => $i; }")).toBe("$i");
    expect(uses("function g() { $f = |fn($x) => $x instanceof $c; $c = 1; }")).toBe("");
    expect(uses("function g() { $f = |fn($x) => $f; }")).toBe("");
    expect(uses("function g() { foreach ([1] as $i) { $f = |fn() => $c + $i; $c = 1; } }")).toBe("$c, $i");
  });

  it("captures no variable that exists only in a string's text or in another arrow function", () => {
    expect(uses("function g() { $s = <<<X\n \\$later\n X; $f = |fn() => $later ?? 1; }")).toBe("");
    const match = "fn($s) => preg_match('/x/', $s, $m) ? $m[1] : null";
    expect(uses(`function g($l) { $a = array_map(${match}, $l); return array_map(|${match}, $a); }`)).toBe("");
    expect(uses("function g() { return fn() => [$m = 1, |fn() => $m]; }")).toBe("$m");
  });

  it("is not offered when a variable may come from code out of sight", () => {
    for (const code of [
      "$f = |fn($i) => $i . $suffix;",
      "$f = |function ($i) { return $i . $suffix; };",
      "function g($data) { extract($data); return |fn($i) => $i . $suffix; }",
      "function g($n) { f($$n, `ls`); return |fn($i) => $i . $suffix; }",
      "function g($n) { $$n = 1; return |fn($i) => $i . $suffix; }",
      "function g() { require 'a.php'; return |fn($i) => $i . $suffix; }",
    ]) {
      expect(converted(code), code).toBeNull();
    }
    expect(uses("function g($data) { extract($data); return |fn($i) => $i . $data; }")).toBe("$data");
  });

  it("keeps the variables of property hooks apart", () => {
    const hooks = (set: string) => `class A { public $a { get { $w = 1; return $w; } set${set} } }`;
    expect(uses(hooks(" { $this->f = |fn() => $w ?? $value; }"))).toBe("$value");
    expect(uses("class A { public $a { get => f(|fn() => $value ?? 1); } }")).toBe("");
    expect(uses(hooks("(int $v) { $this->f = |fn() => $v ?? $value; }"))).toBe("$v");
    expect(uses(hooks(" => f(|fn() => $value);"))).toBe("$value");
  });

  it("finds variables in strings, heredocs and nested functions", () => {
    const used = (value: string) => uses(`$a = $b = $c = 1;\n$f = |fn($p) => ${value};`);
    expect(used('"$a {$b[1]} ${c} \\$p"')).toBe("$a, $b, $c");
    expect(used('"${c[1]}"')).toBe("$c");
    expect(used("<<<X\n  $a {$b->c} {$_GET['x']}\n  X")).toBe("$a, $b");
    expect(used("<<<'X'\n  $a\n  X")).toBe("");
    expect(used("`ls $a`")).toBe("$a");
    expect(used("function ($b) use (&$a) { $c = 1; return $c; }")).toBe("$a");
    expect(used("fn($a) => $a + $b")).toBe("$b");
    expect(used("new class($a) { public $b = 1; function f($c) { return $c; } }")).toBe("$a");
  });

  it("writes no return for a throw or a function that never returns", () => {
    expect(converted("$f = |fn() => throw new E();")).toBe("$f = function () {\n    throw new E();\n};");
    expect(converted("$f = |fn(): never => exit(1);")).toBe("$f = function (): never {\n    exit(1);\n};");
  });

  it("is not offered on a closure an arrow function can't stand in for", () => {
    for (const code of [
      "$f = |function () { return; };",
      "$f = |function () {};",
      "$f = |function () { f(); return 1; };",
      "$f = |function () { return 1; return 2; };",
      "$f = |function () { // why\n return 1; };",
      "$f = |function () { return 1; /* why */ };",
      "$f = |function () { return 1 /* why */; };",
      "$f = |function () /* why */ { return 1; };",
      "$f = |function () { ?> x <?php return 1; };",
      "$f = |function () use (&$a) { return $a; };",
      "$f = |function () use ($a) { return compact('a'); };",
      "$f = |function () use ($a, $n) { return $$n; };",
      "$f = |function () use ($a) { return include 'a.php'; };",
      "$f = |function () use ($a) { return require_once 'a.php'; };",
      '$f = |function () use ($a, $n) { return "${$n}"; };',
      "$f = |function () use ($a) { return \"${'a'}\"; };",
      '$f = |function () use ($a, $n) { return "${$n} ${a}"; };',
      "$f = |function () use ($a) { return compact('a') . `ls`; };",
      "$f = |function ($x) use (\n  $a, // why\n  $b\n) { return $x + $a; };",
      "$f = |function () use ($a, $n) { return <<<X\n  {$$n}\n  X; };",
      "?><script>a.map(|function (x) { return x + 1; });</script>",
      "|function f() { return 1; }",
      "class A { |function f() { return 1; } }",
      "$f = '|function () { return 1; }';",
    ]) {
      expect(converted(code), code).toBeNull();
    }
  });

  it("is not offered when the arrow function would see a variable the closure doesn't", () => {
    expect(converted("$a = 1; $f = |function () { return isset($a); };")).toBeNull();
    expect(converted("$a = 1; $f = |function () { return <<<X\n  $a\n  X; };")).toBeNull();
    expect(
      converted("function g() { return |function ($l) { return preg_match('/x/', $l, $m) ? $m[1] : null; }; }"),
    ).toBe("function g() { return fn($l) => preg_match('/x/', $l, $m) ? $m[1] : null; }");
  });

  it("is not offered where the rest of the expression would join the body, or a constant is expected", () => {
    for (const code of [
      "$f = |function () { return 1; } and g();",
      "$x = $a ¦> |function ($x) { return $x; };",
      "$x = $a ¦> /* c */ |function ($x) { return $x; };",
      "$x = $a ¦> // c\n  # d\n  |function ($x) { return $x; };",
      "$x = new #[T(|static function () { return 1; })] class {};",
      "$x = $a ¦> |fn($x) => $x ¦> g(...);",
      "class A { public $f = |static function () { return 1; }; }",
      "class A { const F = |static function () { return 1; }; }",
      "function g($f = |static function () { return 1; }) {}",
      "class A { function __construct(private $f = |static function () { return 1; }) {} }",
      "#[T(|static function () { return 1; })] function g() {}",
    ]) {
      expect(converted(code), code).toBeNull();
    }
    expect(converted("$x = (|function () { return 1; })();")).toBe("$x = (fn() => 1)();");
    expect(converted("$x = $c ? |function () { return 1; } : 2;")).toBe("$x = $c ? fn() => 1 : 2;");
    expect(converted("$x = g(default: |fn() => 1);")).toBe("$x = g(default: function () {\n    return 1;\n});");
    // `and` belongs to the arrow function's body.
    expect(converted("$f = |fn() => 1 and g();")).toBe("$f = function () {\n    return 1 and g();\n};");
    expect(converted("$x = $c ?? |function () { return 1; };")).toBe("$x = $c ?? fn() => 1;");
  });

  it("is not offered while the function is incomplete", () => {
    expect(converted("$f = |function () { return 1; ")).toBeNull();
    expect(converted("$f = |function ( { return 1; };")).toBeNull();
    expect(converted("$f = |fn($x) => ;")).toBeNull();
  });

  it("is not offered where the parser misreads a method named like a keyword", () => {
    expect(converted("f(|fn($t) => Str::match('a'.g('b', 'c').'d', $t));")).toBeNull();
    expect(converted("f(|function ($t) { return Str::match('a', $t); });")).toBe("f(fn($t) => Str::match('a', $t));");
  });

  it("reads a file the editor has not parsed to the end", () => {
    const filler = "f('a', [1, 2, 3], $o->p);\n".repeat(4000);
    const state = EditorState.create({
      doc: `${OPEN}${filler}$z = 1; $f = fn() => $z;\n${filler}`,
      extensions: [support!],
    });
    expect(syntaxTree(state).length).toBeLessThan(state.doc.length);
    let found = null;
    // Each call parses for a limited time and goes on from where the last one stopped.
    for (let i = 0; i < 200 && !found; i++)
      found = arrowFunctionChanges(state, OPEN.length + filler.length + "$z = 1; $f = ".length);
    expect(state.update({ changes: found!.changes }).state.doc.toString()).toContain("$f = function () use ($z) {");
  });

  it("is a PHP intention that works on the text at the time it runs", () => {
    const view = new EditorView({ state: stateOf("$f = |function () { return 1; };") });
    const intentions = languageSemantics("php")!.intentions!(view);
    expect(intentions.map((i) => i.label)).toEqual(["Convert closure to arrow function", "Make closure static"]);
    view.dispatch({ changes: { from: OPEN.length, insert: "$b = 2; " } });
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe("<?php $b = 2; $f = fn() => 1;");
    expect(phpArrowFunctionIntentions(view).map((i) => i.label)).toEqual(["Convert arrow function to closure"]);
    // The caret is on an arrow function now: a stale "to arrow function" must not turn it back.
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe("<?php $b = 2; $f = fn() => 1;");
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    expect(phpArrowFunctionIntentions(view)).toEqual([]);
    view.destroy();
  });

  it("offers no arrow function when the project is set to a PHP version without them", () => {
    const before = useProject.getState().settings;
    const labels = (code: string, languageLevel: string) => {
      useProject.setState({ settings: { languages: { php: { languageLevel } } } as typeof before });
      const view = new EditorView({ state: stateOf(code) });
      const found = phpArrowFunctionIntentions(view).map((i) => i.label);
      view.destroy();
      return found;
    };
    try {
      expect(labels("$f = |function () { return 1; };", "7.3")).toEqual([]);
      expect(labels("$f = |function () { return 1; };", "7.4")).toEqual(["Convert closure to arrow function"]);
      expect(labels("$f = |function () { return 1; };", "")).toEqual(["Convert closure to arrow function"]);
      expect(labels("$f = |fn() => 1;", "7.3")).toEqual(["Convert arrow function to closure"]);
    } finally {
      useProject.setState({ settings: before });
    }
  });

  it("is not offered in a read-only editor", () => {
    const view = new EditorView({ state: stateOf("$f = |fn() => 1;", true) });
    expect(phpArrowFunctionIntentions(view)).toEqual([]);
    view.destroy();
  });
});
