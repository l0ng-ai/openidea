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
