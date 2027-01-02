import "./index";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { PHP_IS_NULL_INSPECTION, PHP_STR_FUNCTIONS_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { rangeToOffsets } from "../../positions";
import { languageSemantics } from "../index";
import { literalLength, modernCalls, phpModernCallsExtension, phpModernCallIntentions } from "./modernCalls";

const PATH = "/p/modern.php";
const PREFIX = "<?php ";
const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const views: EditorView[] = [];

function setSettings(level?: string, profile: Record<string, { enabled: boolean }> = {}) {
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({
    settings: { inspections, languages: level ? { php: { languageLevel: level } } : {} } as unknown as Settings,
  });
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

const stateOf = (body: string) =>
  completedSyntaxState(EditorState.create({ doc: PREFIX + body, extensions: [support!] }));

/** Each finding of `body` applied alone: [reported text, result]. */
function rewrites(body: string): Array<[string, string]> {
  const state = stateOf(body);
  return modernCalls(state).map((f) => [
    state.doc.sliceString(f.from, f.to),
    state
      .update({ changes: { from: f.from, to: f.to, insert: f.insert } })
      .state.doc.toString()
      .slice(PREFIX.length),
  ]);
}

function mount(marked: string, plugin = false) {
  const [before, after] = marked.split("¦") as [string, string];
  const ctx: EditorDocContext = { doc: 3, path: PATH, language: "php", uiMode: "php", readOnly: false };
  const state = completedSyntaxState(
    EditorState.create({
      doc: before + after,
      selection: { anchor: before.length },
      extensions: [lspDoc.of(ctx), support!, ...(plugin ? [phpModernCallsExtension()] : [])],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

describe("str_* functions", () => {
  it.each([
    ["$r = strpos($h, $n) !== false;", "$r = str_contains($h, $n);"],
    ["$r = strpos($h, 'x') === false;", "$r = !str_contains($h, 'x');"],
    ["$r = false !== \\strpos($h, $n);", "$r = \\str_contains($h, $n);"],
    ["$r = strpos($h, $n) === 0;", "$r = str_starts_with($h, $n);"],
    ["$r = strpos($h, $n) !== 0;", "$r = !str_starts_with($h, $n);"],
    ["$r = substr($h, 0, 3) === 'abc';", "$r = str_starts_with($h, 'abc');"],
    ["$r = 'abc' !== substr($h, 0, 3);", "$r = !str_starts_with($h, 'abc');"],
    ["$r = substr($h, 0, strlen($n)) === $n;", "$r = str_starts_with($h, $n);"],
    ['$r = substr($h, -3) === "xyz";', '$r = str_ends_with($h, "xyz");'],
    ["if (SUBSTR($path, -4) === '.php') {}", "if (str_ends_with($path, '.php')) {}"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it.each([
    ["loose comparisons", "$r = strpos($h, $n) != false; $s = strpos($h, $n) == 0;"],
    ["an offset", "$r = strpos($h, $n, 2) !== false;"],
    ["case-insensitive search", "$r = stripos($h, $n) !== false;"],
    ["a length that differs from the literal", "$r = substr($h, 0, 2) === 'abc'; $s = substr($h, -2) === 'abc';"],
    ["another needle than the measured one", "$r = substr($h, 0, strlen($m)) === $n;"],
    ["a literal with interpolation", '$r = substr($h, 0, 2) === "$x";'],
    ["a method", "$r = $s->strpos($h, $n) !== false;"],
    ["a namespaced function", "$r = Foo\\strpos($h, $n) !== false;"],
    ["named arguments", "$r = strpos(haystack: $h, needle: $n) !== false;"],
    ["a comment inside", "$r = strpos($h, /* n */ $n) !== false;"],
  ])("leaves %s alone", (_, body) => {
    expect(rewrites(body)).toEqual([]);
  });

  it("counts bytes and escapes of single-quoted literals", () => {
    expect(literalLength("'ab'")).toBe(2);
    expect(literalLength("'\\''")).toBe(1);
    expect(literalLength("'ż'")).toBe(2);
    expect(literalLength('"a\\n"')).toBeNull();
    expect(rewrites("$r = substr($h, -2) === 'ż';").map(([, r]) => r)).toEqual(["$r = str_ends_with($h, 'ż');"]);
  });

  it("needs PHP 8.0", () => {
    setSettings("7.4");
    expect(rewrites("$r = strpos($h, $n) !== false;")).toEqual([]);
    setSettings("8.0");
    expect(rewrites("$r = strpos($h, $n) !== false;")).toHaveLength(1);
  });
});

describe("dirname(__FILE__)", () => {
  it.each([
    ["require dirname(__FILE__) . '/a.php';", "require __DIR__ . '/a.php';"],
    ["$d = \\dirname(__file__);", "$d = __DIR__;"],
    ["$d = dirname(__FILE__, 1);", "$d = __DIR__;"],
    ["$d = dirname(__FILE__, 2);", "$d = dirname(__DIR__);"],
    ["$d = dirname(__FILE__, 3);", "$d = dirname(__DIR__, 2);"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("leaves other arguments alone", () => {
    expect(rewrites("$d = dirname(__DIR__); $e = dirname($f); $g = dirname(__FILE__, $n);")).toEqual([]);
  });
});

describe("isset ternary", () => {
  it.each([
    ["$v = isset($a['k']) ? $a['k'] : 'none';", "$v = $a['k'] ?? 'none';"],
    ["$v = isset($a[ 'k' ]) ? $a['k'] : null;", "$v = $a[ 'k' ] ?? null;"],
    ["$v = !isset($o->p) ? 1 : $o->p;", "$v = $o->p ?? 1;"],
    ["$v = isset($a) ? $a : ($b ? 1 : 2);", "$v = $a ?? ($b ? 1 : 2);"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it.each([
    ["another value", "$v = isset($a) ? $b : $c;"],
    ["several arguments", "$v = isset($a, $b) ? $a : $c;"],
    ["a short ternary", "$v = isset($a) ?: $c;"],
    ["empty()", "$v = !empty($a) ? $a : $c;"],
  ])("leaves %s alone", (_, body) => {
    expect(rewrites(body)).toEqual([]);
  });

  it("needs PHP 7.0", () => {
    setSettings("5.6");
    expect(rewrites("$v = isset($a) ? $a : 1;")).toEqual([]);
  });
});

describe("is_null()", () => {
  it.each([
    ["if (is_null($x)) {}", "if ($x === null) {}"],
    ["if (!is_null($x)) {}", "if ($x !== null) {}"],
    ["return is_null($this->a) && $b;", "return $this->a === null && $b;"],
    ["$s = is_null($x) . 'x';", "$s = ($x === null) . 'x';"],
    ["$t = is_null($a ?: $b);", "$t = ($a ?: $b) === null;"],
    ["f(\\is_null($x));", "f($x === null);"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });
});

describe("get_class()", () => {
  it.each([
    ["class A { function f() { return get_class(); } }", "class A { function f() { return self::class; } }"],
    ["trait T { function f() { return get_class($this); } }", "trait T { function f() { return static::class; } }"],
    ["enum E { function f() { return \\get_class(); } }", "enum E { function f() { return self::class; } }"],
    [
      "class A { function f() { return fn() => get_class($this); } }",
      "class A { function f() { return fn() => static::class; } }",
    ],
    ["$n = get_class($x);", "$n = $x::class;"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("needs a method for 'self' and '$this', and a variable argument", () => {
    expect(rewrites("$n = get_class();")).toEqual([]);
    expect(rewrites("$n = get_class($this);")).toEqual([]);
    expect(rewrites("class A { function f() { function g() { return get_class(); } } }")).toEqual([]);
    expect(rewrites("$n = get_class($a->b);")).toEqual([]);
    expect(rewrites("$n = get_class($a, $b);")).toEqual([]);
  });

  it("needs PHP 5.5, and PHP 8.0 for a variable", () => {
    const body = "class A { function f() { $a = get_class(); $b = get_class($o); } }";
    setSettings("7.4");
    expect(rewrites(body).map(([t]) => t)).toEqual(["get_class()"]);
    setSettings("5.4");
    expect(rewrites(body)).toEqual([]);
  });
});

describe("type casts", () => {
  it.each([
    ["$i = intval($x);", "$i = (int) $x;"],
    ["$f = floatval($a['k']);", "$f = (float) $a['k'];"],
    ["$f = \\doubleval($o->p);", "$f = (float) $o->p;"],
    ["$s = strval(f());", "$s = (string) f();"],
    ["$b = BoolVal(-$x);", "$b = (bool) -$x;"],
    ["$i = intval($a + $b);", "$i = (int) ($a + $b);"],
    ["$i = intval($x) ** 2;", "$i = ((int) $x) ** 2;"],
    ["$i = 2 ** intval($x);", "$i = 2 ** (int) $x;"],
    ["$c = strval($x)[0];", "$c = ((string) $x)[0];"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("leaves a base, spread and named arguments alone", () => {
    expect(rewrites("$i = intval($x, 16);")).toEqual([]);
    expect(rewrites("$i = intval(...$a);")).toEqual([]);
    expect(rewrites("$i = intval(value: $x);")).toEqual([]);
    expect(rewrites("$i = $o->intval($x);")).toEqual([]);
  });
});

describe("combined assignment", () => {
  it.each([
    ["$x = $x + 1;", "$x += 1;"],
    ["$x = $x - $a * $b;", "$x -= $a * $b;"],
    ["$this->n = $this->n * 2;", "$this->n *= 2;"],
    ["$a['k'] = $a[ 'k' ] | 4;", "$a['k'] |= 4;"],
    ["self::$c = self::$c % 3;", "self::$c %= 3;"],
    ["$x = $x ** 2 ** 3;", "$x **= 2 ** 3;"],
    ["$x = $x << 1;", "$x <<= 1;"],
    ["$x = $x & $m;", "$x &= $m;"],
    ["$s = $s . 'a';", "$s .= 'a';"],
    ["$s = $s . 'a' . $b . 'c';", "$s .= 'a' . $b . 'c';"],
    ["$x = $x ?? [];", "$x ??= [];"],
    ["f($x = $x + 1);", "f($x += 1);"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("leaves other shapes alone", () => {
    for (const body of [
      "$x = 1 + $x;",
      "$x = $x - $a - $b;",
      "$x = $x && $y;",
      "$x = $x == 1;",
      "$x = $y + 1;",
      "$a[$i++] = $a[$i++] + 1;",
      "$a[f()] = $a[f()] + 1;",
      "$x = $x /* c */ + 1;",
      "$x += $x + 1;",
      "$x = &$x;",
    ]) {
      expect(rewrites(body), body).toEqual([]);
    }
  });

  it("needs PHP 7.4 for '??='", () => {
    setSettings("7.3");
    expect(rewrites("$x = $x ?? 1; $y = $y + 1;").map(([t]) => t)).toEqual(["$y = $y + 1"]);
  });
});

describe("function aliases", () => {
  it.each([
    ["$n = sizeof($a);", "$n = count($a);"],
    ["$s = JOIN(',', $a);", "$s = implode(',', $a);"],
    ["$s = \\chop($s);", "$s = \\rtrim($s);"],
    ["if (is_integer($x) || is_long($y)) {}", "if (is_int($x) || is_long($y)) {}"],
    ["$k = key_exists('k', $a);", "$k = array_key_exists('k', $a);"],
    ["fputs($h, $s);", "fwrite($h, $s);"],
  ])("%s", (body, result) => {
    expect(rewrites(body)[0]?.[1]).toBe(result);
  });

  it("reports only the name, and only global calls", () => {
    expect(rewrites("$n = sizeof($a);").map(([t]) => t)).toEqual(["sizeof"]);
    expect(rewrites("$o->join($a); A::pos($b); Foo\\sizeof($c); $f = 'sizeof';")).toEqual([]);
  });
});

describe("short ternary", () => {
  it.each([
    ["$v = $a ? $a : $b;", "$v = $a ?: $b;"],
    ["$v = $o->p['k'] ? $o->p[ 'k' ] : 'd';", "$v = $o->p['k'] ?: 'd';"],
    ["$v = $a ? $a : ($b ? 1 : 2);", "$v = $a ?: ($b ? 1 : 2);"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("leaves side effects and other values alone", () => {
    expect(rewrites("$v = f() ? f() : 1;")).toEqual([]);
    expect(rewrites("$v = $a[$i++] ? $a[$i++] : 1;")).toEqual([]);
    expect(rewrites("$v = $a ? $b : $a;")).toEqual([]);
    expect(rewrites("$v = $a ?: $b;")).toEqual([]);
  });

  it("needs PHP 5.3", () => {
    setSettings("5.2");
    expect(rewrites("$v = $a ? $a : $b;")).toEqual([]);
  });
});

describe("redundant casts", () => {
  it.each([
    ["$i = (int) (int) $x;", "$i = (int) $x;"],
    ["$i = (int)(integer)$x;", "$i = (integer)$x;"],
    ["$i = (int) 5;", "$i = 5;"],
    ["$f = (float) 1.5;", "$f = 1.5;"],
    ['$s = (string) "a$b";', '$s = "a$b";'],
    ["$b = (bool) ((boolean) $x);", "$b = ((boolean) $x);"],
    ["$a = (array) [];", "$a = [];"],
    ["$b = ( BOOL ) true;", "$b = true;"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("leaves casts that change the value alone", () => {
    expect(rewrites("$i = (int) $x; $f = (float) 5; $s = (string) 5; $i = (int) (string) $x; $i = (int) -5;")).toEqual(
      [],
    );
  });
});

describe("static closures", () => {
  it.each([
    ["$f = function ($x) { return $x * 2; };", "$f = static function ($x) { return $x * 2; };"],
    ["$f = fn($x) => $x + $y;", "$f = static fn($x) => $x + $y;"],
    ["$f = function &() use ($a) { return $a; };", "$f = static function &() use ($a) { return $a; };"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("reports the keyword only", () => {
    expect(rewrites("$f = fn() => 1;").map(([t]) => t)).toEqual(["fn"]);
  });

  it("leaves closures that may use $this alone", () => {
    expect(rewrites("$f = function () { return $this->a; };")).toEqual([]);
    expect(rewrites("$f = fn() => $THIS;")).toEqual([]);
    expect(rewrites("$f = function () { include 'view.php'; };")).toEqual([]);
    expect(rewrites("$f = static function () {}; $g = static fn() => 1;")).toEqual([]);
  });

  const inClass = (code: string, method = "function run()") =>
    rewrites(
      `class A extends \\App\\Base { ${method} { return ${code}; } function own() {} static function make() {} }`,
    );

  it.each([
    "fn() => parent::run()",
    "function () { return parent::run(...); }",
    "fn() => PARENT::run()",
    "fn() => Base::run()",
    "fn() => \\App\\Base::run()",
    "fn() => self::own()",
    "fn() => static::own()",
    "fn() => A::Own()",
    "fn() => self::inherited()",
    "fn() => self::$name()",
    "fn() => [self::make(), self::own()]",
    "fn() => fn() => parent::run()",
  ])("leaves %s in a method alone: the call passes $this on", (code) => {
    expect(inClass(code)).toEqual([]);
  });

  it.each([
    "fn() => self::make()",
    "fn() => static::MAKE()",
    "fn() => A::make(...)",
    "fn() => self::LIMIT + parent::LIMIT",
    "fn() => self::$items",
    "fn() => Other::run()",
    "fn() => new class extends Other { function f() { return parent::f(); } }",
  ])("reports %s in a method", (code) => {
    expect(inClass(code).map(([, r]) => r)).toEqual([expect.stringContaining(`return static ${code};`)]);
  });

  it("reports calls on the class where there is no $this to pass on", () => {
    expect(inClass("fn() => parent::run()", "static function run()")).toHaveLength(1);
    expect(rewrites("$f = fn() => A::run();")).toHaveLength(1);
  });

  it.each([
    ["trait T { function f() { return fn() => self::g(); } function g() {} }", 0],
    ["trait T { function f() { return fn() => self::g(); } static function g() {} }", 1],
    ["enum E { function f() { return fn() => self::g(); } function g() {} }", 0],
    ["enum E { function f() { return fn() => self::g(); } static function g() {} }", 1],
    ["enum E: string { function f() { return fn($v) => self::tryFrom($v) ?? self::cases()[0]; } }", 1],
    ["class A { function f() { return fn($v) => self::from($v); } }", 0],
    ["class A extends B { public $p { get => fn() => parent::run(); } }", 0],
    ["class A { public $p { get { return fn() => self::g(); } } static function g() {} }", 1],
    [
      "class A { static function f() { return new class extends B { public $p { get => fn() => parent::g(); } }; } }",
      0,
    ],
  ])("looks up methods in the class around: %s", (body, count) => {
    expect(rewrites(body)).toHaveLength(count);
  });

  it("reports only the outer closure when the inner one uses $this", () => {
    expect(rewrites("$f = function () { return fn() => $this; };")).toEqual([]);
    expect(rewrites("$f = function () { return fn() => 1; };").map(([t]) => t)).toEqual(["function", "fn"]);
  });

  it("needs PHP 5.4", () => {
    setSettings("5.3");
    expect(rewrites("$f = function () {};")).toEqual([]);
  });
});

describe("nullsafe operator", () => {
  it.each([
    ["$v = $a !== null ? $a->b() : null;", "$v = $a?->b();"],
    ["$v = null !== $a ? $a->b : null;", "$v = $a?->b;"],
    ["$v = $a === null ? null : $a->b;", "$v = $a?->b;"],
    ["$v = $o->p !== NULL ? $o->p->q['k']->r() : null;", "$v = $o->p?->q['k']->r();"],
    ["$v = $a !== null ? $a->b->c($a->d) : null;", "$v = $a?->b->c($a->d);"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("leaves other ternaries alone", () => {
    expect(rewrites("$v = $a != null ? $a->b : null;")).toEqual([]);
    expect(rewrites("$v = $a !== null ? $a->b : 0;")).toEqual([]);
    expect(rewrites("$v = $a === null ? $a->b : null;")).toEqual([]);
    expect(rewrites("$v = $a !== null ? $b->c : null;")).toEqual([]);
    expect(rewrites("$v = $a !== null ? f($a->b) : null;")).toEqual([]);
    expect(rewrites("$v = $a !== null ? $a::b() : null;")).toEqual([]);
    expect(rewrites("$v = f() !== null ? f()->b : null;")).toEqual([]);
  });

  it("needs PHP 8.0", () => {
    setSettings("7.4");
    expect(rewrites("$v = $a !== null ? $a->b : null;")).toEqual([]);
  });
});

describe("first-class callables", () => {
  it.each([
    ["$f = Closure::fromCallable('strlen');", "$f = strlen(...);"],
    ['$f = \\Closure::fromCallable("Foo::bar");', "$f = Foo::bar(...);"],
    ["$f = Closure::fromCallable([$this, 'run']);", "$f = $this->run(...);"],
    ["$f = Closure::fromCallable(array(Foo::class, 'run'));", "$f = Foo::run(...);"],
    ["$f = closure::FROMCALLABLE(['Foo', 'run']);", "$f = Foo::run(...);"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("qualifies names from strings in a namespace", () => {
    expect(rewrites("namespace App; $f = Closure::fromCallable('strlen');").map(([, r]) => r)).toEqual([
      "namespace App; $f = \\strlen(...);",
    ]);
    expect(rewrites("use Foo\\Bar; $f = Closure::fromCallable([Bar::class, 'x']);").map(([, r]) => r)).toEqual([
      "use Foo\\Bar; $f = Bar::x(...);",
    ]);
  });

  it("leaves other arguments alone", () => {
    expect(rewrites("$f = Closure::fromCallable($callable);")).toEqual([]);
    expect(rewrites("$f = Closure::fromCallable([$obj, 'run']);")).toEqual([]);
    expect(rewrites("$f = Closure::fromCallable('self::run');")).toEqual([]);
    expect(rewrites('$f = Closure::fromCallable("run$x");')).toEqual([]);
    expect(rewrites("$f = Foo::fromCallable('strlen');")).toEqual([]);
  });

  it("needs PHP 8.1", () => {
    setSettings("8.0");
    expect(rewrites("$f = Closure::fromCallable('strlen');")).toEqual([]);
  });
});

describe("implode argument order", () => {
  it.each([
    ["$s = implode($parts, ', ');", "$s = implode(', ', $parts);"],
    ['$s = \\JOIN(explode(",", $x), "-");', '$s = \\JOIN("-", explode(",", $x));'],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });

  it("leaves the PHP 8 order alone", () => {
    expect(rewrites("$s = implode(', ', $parts); $t = implode($a, $b); $u = implode('a', 'b');")).toEqual([]);
  });
});

describe("functions of the file's own", () => {
  const USES = [
    "$r = strpos($h, $n) !== false;",
    "$d = dirname(__FILE__);",
    "$r = is_null($x);",
    "$c = get_class($x);",
    "$i = intval($x);",
    "$n = sizeof($x);",
    "$s = join($parts, ',');",
  ];
  const NAMES = ["strpos", "dirname", "is_null", "get_class", "intval", "sizeof", "join"];

  it.each(USES.map((use, i) => [use, NAMES[i]!]))("leaves %s alone when '%s' is imported or declared", (use, name) => {
    for (const head of [
      `namespace App; use function App\\Str\\${name};`,
      `use function App\\Str\\${name};`,
      `use function App\\Str\\other, \\App\\Str\\${name.toUpperCase()};`,
      `use function App\\Str\\find as ${name};`,
      `use function App\\{other, Str\\${name}};`,
      `use App\\{Str, function Str\\find as ${name}};`,
      `namespace App; function ${name}() {}`,
      `namespace App; if (true) { function &${name}() {} }`,
      `namespace App { function ${name}() {} } namespace App {`,
    ])
      expect(rewrites(`${head} ${use}${head.endsWith("{") ? " }" : ""}`), head).toEqual([]);
  });

  it.each(USES)("still rewrites %s in a namespace", (use) => {
    const [[, plain]] = rewrites(use) as [[string, string]];
    const name = NAMES[USES.indexOf(use)]!;
    for (const head of [
      "namespace App; use App\\Str; use const App\\strpos;",
      `namespace App; use function ${name}; use function \\count, str_contains;`,
      `namespace App; use App\\${name}; use App\\{Str, ${name} as A};`,
      `namespace App; use function App\\${name} as other;`,
      `namespace App; class A { function ${name}() {} }`,
      `namespace Lib; use function Str\\${name}; function ${name}2() {} namespace App;`,
      `namespace Lib; function ${name}() {} namespace App;`,
      `if (!function_exists('${name}')) { function ${name}() {} }`,
    ])
      expect(
        rewrites(`${head} ${use}`).map(([, r]) => r),
        head,
      ).toEqual([`${head} ${plain}`]);
  });

  it("rewrites a call with a leading '\\' whatever the file declares", () => {
    const head = "namespace App; use function Str\\join; function strpos() {} ";
    expect(rewrites(`${head}$s = \\join($parts, ',');`).map(([, r]) => r)).toContain(
      `${head}$s = \\join(',', $parts);`,
    );
    expect(rewrites(`${head}$r = \\strpos($h, $n) === 0;`)).toHaveLength(1);
  });

  it.each([
    ["the new name", "namespace App; function str_contains() {} $r = strpos($h, $n) !== false;"],
    ["the alias's original", "namespace App; use function App\\count; $n = sizeof($x);"],
    ["strlen", "namespace App; function strlen() {} $r = \\substr($h, 0, strlen($n)) === $n;"],
  ])("does not rewrite when %s is the file's own", (_, body) => {
    expect(rewrites(body)).toEqual([]);
  });
});

describe("strings with variables or escapes", () => {
  it.each([
    ["a combined assignment", '$row["new_$k"] = $row["old_$k"] + 1;'],
    ["a chain of concatenations", '$row["new_$k"] = $row["old_$k"] . "a" . "b";'],
    ["an isset ternary", '$r = isset($row["new_$k"]) ? $row["old_$k"] : 0;'],
    ["a negated isset ternary", '$r = !isset($row["new_$k"]) ? 0 : $row["old_$k"];'],
    ["a short ternary", '$r = $row["new_$k"] ? $row["old_$k"] : 0;'],
    ["a null check", '$r = $row["new_$k"] !== null ? $row["old_$k"]->id : null;'],
    ["braces around the variable", '$row["{$k}_new"] = $row["{$k}_old"] + 1;'],
    ["text between two variables", '$row["$a-$b"] = $row["$a.$b"] + 1;'],
    ["a space at the end", '$row["$k "] = $row["$k"] + 1;'],
    ["a string and the variable in it", '$row["$k"] = $row[$k] . "x";'],
    ["an escape", '$row["a\\n"] = $row["b\\n"] + 1;'],
  ])("compares their text in %s", (_, body) => {
    expect(rewrites(body)).toEqual([]);
  });

  it.each([
    ['$row["new_$k"] = $row[ "new_$k" ] + 1;', '$row["new_$k"] += 1;'],
    ['$r = isset($row["{$k}\\n"]) ? $row["{$k}\\n"] : 0;', '$r = $row["{$k}\\n"] ?? 0;'],
    ['$r = $row["new_$k"] ? $row["new_$k"] : 0;', '$r = $row["new_$k"] ?: 0;'],
    ['$r = $row["new_$k"] !== null ? $row["new_$k"]->id : null;', '$r = $row["new_$k"]?->id;'],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });
});

describe("spacing around the rewrite", () => {
  it.each([
    ["return(int) 5;", "return 5;"],
    ["return(bool)true;", "return true;"],
    ["return'abc' === substr($h, 0, 3);", "return str_starts_with($h, 'abc');"],
    ["$ok = is_null($x)and $y;", "$ok = $x === null and $y;"],
    ["$s = 'a'.(int)5 .'b';", "$s = 'a'. 5 .'b';"],
    ["$s = strval(5).'b';", "$s = (string) 5 .'b';"],
    ["$s = strval($x1).'b';", "$s = (string) $x1.'b';"],
    ["return(int)(int) $x;", "return(int) $x;"],
  ])("%s", (body, result) => {
    expect(rewrites(body).map(([, r]) => r)).toEqual([result]);
  });
});

describe("Alt+Enter and the inspection", () => {
  it("offers the fix at the caret, also with the inspection off", () => {
    const view = mount("<?php if (is_n¦ull($x)) {}");
    const [row] = phpModernCallIntentions(view);
    expect(row).toMatchObject({ id: "php.replaceIsNull", label: "Replace with '=== null'", quickFix: false });
    row!.run();
    expect(view.state.doc.toString()).toBe("<?php if ($x === null) {}");
  });

  it("offers a quick fix on the reported range through the PHP semantics", () => {
    const view = mount("<?php $r = strpos($h, $n) !== f¦alse;");
    const from = view.state.doc.toString().indexOf("strpos");
    const to = view.state.doc.toString().indexOf(";");
    const fixes = languageSemantics("php")!.quickFixes!(view, from, to);
    expect(fixes.map((f) => f.label)).toEqual(["Replace with 'str_contains()'"]);
    expect(languageSemantics("php")!.intentions!(view).map((i) => i.id)).toContain("php.replaceWithStrFunction");
  });

  it("publishes a weak warning per rule that is on, and is_null only when turned on", async () => {
    vi.useFakeTimers();
    const text = "<?php\n$r = strpos($h, $n) !== false;\n$d = dirname(__FILE__);\n$n = is_null($x);\n";
    const view = mount(text + "¦", true);
    await vi.advanceTimersByTimeAsync(500);
    const reported = () =>
      diagnosticsFor(PATH).map((d) => {
        const { from, to } = rangeToOffsets(view.state.doc, d.range);
        return [view.state.doc.sliceString(from, to), d.severity, d.code];
      });
    expect(reported()).toEqual([
      ["strpos($h, $n) !== false", "info", PHP_STR_FUNCTIONS_INSPECTION],
      ["dirname(__FILE__)", "info", "builtin:php-dirname-file"],
    ]);
    setSettings(undefined, { [PHP_IS_NULL_INSPECTION]: { enabled: true } });
    await vi.advanceTimersByTimeAsync(500);
    expect(reported().map(([t]) => t)).toEqual(["strpos($h, $n) !== false", "dirname(__FILE__)", "is_null($x)"]);
    expect(diagnosticsFor(PATH).find((d) => d.code === PHP_IS_NULL_INSPECTION)?.message).toBe(
      "'is_null(...)' can be replaced with '=== null'",
    );
  });
});
