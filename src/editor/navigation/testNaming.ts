/**
 * Go to Test / Go to Test Subject (⇧⌘T) naming conventions, per language:
 * JVM / .NET `FooTest`, `FooTests`, `TestFoo`; Go `foo_test.go`; Python
 * `test_foo.py`, `foo_test.py`; JS/TS `foo.test.ts`, `foo.spec.ts`; Ruby
 * `foo_spec.rb`, `foo_test.rb`; Dart `foo_test.dart`; Elixir `foo_test.exs`
 * for `foo.ex`; C/C++ `foo_test.cc`, `test_foo.c`, also for `foo.h`; Rust integration tests
 * `tests/foo.rs` (unit tests live in the file's `#[cfg(test)] mod`). Pure: no
 * IPC.
 */
import { HEADERS, SOURCES } from "./headerSource";

export interface SplitName {
  stem: string;
  /** Extension(s) after the stem, with the dot: `.java`, `.test.ts`. */
  ext: string;
}

const JS_EXT = /\.(?:[cm]?[jt]sx?)$/;
const JS_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"];
const JVM_EXT = /\.(java|kt|kts|scala|groovy|cs|fs|vb|swift|php)$/;
const ELIXIR_EXT = /\.exs?$/;
const C_SOURCE_EXTS = SOURCES.map((e) => `.${e}`);
const C_HEADER_EXTS = HEADERS.map((e) => `.${e}`);
/** A header's tests are source files; `.cpp` first, for a new one. */
const HEADER_TEST_EXTS = [...new Set([".cpp", ...C_SOURCE_EXTS])];
const isCHeader = (ext: string) => C_HEADER_EXTS.includes(ext);
const isCFile = (ext: string) => C_SOURCE_EXTS.includes(ext) || isCHeader(ext);

export function splitName(name: string): SplitName {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? { stem: name.slice(0, dot), ext: name.slice(dot) } : { stem: name, ext: "" };
}

/** Whether `name` looks like a test by name alone (the test roots are checked separately). */
export function isTestName(name: string): boolean {
  const { stem, ext } = splitName(name);
  if (/^\.(test|spec)$/.test(splitName(stem).ext) && JS_EXT.test(ext)) return true;
  if (ext === ".go" || ext === ".dart" || ext === ".exs") return stem.endsWith("_test");
  if (ext === ".py") return stem.startsWith("test_") || stem.endsWith("_test") || stem === "conftest";
  if (ext === ".rb") return stem.endsWith("_spec") || stem.endsWith("_test");
  if (JVM_EXT.test(name))
    return /^Test[A-Z0-9_]/.test(stem) || (/Tests?$/.test(stem) && stem !== "Test" && stem !== "Tests");
  if (isCFile(ext)) return stem.startsWith("test_") || stem.endsWith("_test") || stem.endsWith("_unittest");
  return false;
}

/** `names` with each of `exts` other than their own extension. */
const withExts = (names: readonly string[], exts: readonly string[]) =>
  exts.flatMap((ext) => names.map((name) => splitName(name).stem + ext)).filter((name) => !names.includes(name));

const cTestNames = (stem: string, ext: string) => [
  `${stem}_test${ext}`,
  `test_${stem}${ext}`,
  `${stem}_unittest${ext}`,
];

/** File names a test of `name` may have, most conventional first. */
export function testNamesFor(name: string): string[] {
  const { stem, ext } = splitName(name);
  if (JS_EXT.test(name)) return [`${stem}.test${ext}`, `${stem}.spec${ext}`];
  if (ext === ".go" || ext === ".dart") return [`${stem}_test${ext}`];
  // ExUnit runs `.exs` scripts, whatever the module's own extension.
  if (ELIXIR_EXT.test(ext)) return [`${stem}_test.exs`];
  if (ext === ".py") return [`test_${stem}.py`, `${stem}_test.py`];
  if (ext === ".rb") return [`${stem}_spec.rb`, `${stem}_test.rb`];
  if (ext === ".rs") return [`${stem}.rs`, `${stem}_test.rs`, `${stem}_tests.rs`];
  if (JVM_EXT.test(name))
    return [`${stem}Test${ext}`, `${stem}Tests${ext}`, `Test${stem}${ext}`, `${stem}IT${ext}`, `${stem}Spec${ext}`];
  if (isCHeader(ext)) return withExts(cTestNames(stem, ext), HEADER_TEST_EXTS);
  if (isCFile(ext)) return cTestNames(stem, ext);
  return [`${stem}_test${ext}`, `test_${stem}${ext}`];
}

/** Names to try, group by group, when no file has one of `testNamesFor`: tests with another extension. */
export function fallbackTestNamesFor(name: string): string[][] {
  const { stem, ext } = splitName(name);
  if (JS_EXT.test(name)) return [withExts(testNamesFor(name), JS_EXTS)];
  if (isCHeader(ext)) return [cTestNames(stem, ext)];
  if (isCFile(ext)) return [withExts(testNamesFor(name), C_SOURCE_EXTS)];
  return [];
}

/** File names the subject of test `name` may have. */
export function subjectNamesFor(name: string): string[] {
  const { stem, ext } = splitName(name);
  const inner = splitName(stem);
  if (JS_EXT.test(ext) && /^\.(test|spec)$/.test(inner.ext)) {
    const base = inner.stem;
    // `foo.test.ts` may test `foo.tsx` / `foo.js` too.
    return [...new Set([`${base}${ext}`, ...JS_EXTS.map((e) => `${base}${e}`)])];
  }
  if (ext === ".dart" || ELIXIR_EXT.test(ext)) {
    const base = stem.endsWith("_test") ? stem.slice(0, -"_test".length) : "";
    if (!base) return [];
    return ext === ".dart" ? [`${base}.dart`] : [`${base}.ex`, `${base}.exs`];
  }
  const out: string[] = [];
  const strip = (s: string) => out.push(`${s}${ext}`);
  if (ext === ".go" || ext === ".py" || ext === ".rb" || ext === ".rs" || isCFile(ext)) {
    for (const suffix of ["_test", "_tests", "_spec", "_unittest"])
      if (stem.endsWith(suffix) && stem.length > suffix.length) strip(stem.slice(0, -suffix.length));
    if (stem.startsWith("test_") && stem.length > 5) strip(stem.slice(5));
    // Rust integration tests (`tests/foo.rs`) are named like their subject.
    if (ext === ".rs") strip(stem);
    if (!isCFile(ext)) return [...new Set(out)];
  }
  for (const suffix of ["Tests", "Test", "IT", "Spec"])
    if (stem.endsWith(suffix) && stem.length > suffix.length) strip(stem.slice(0, -suffix.length));
  if (/^Test[A-Z0-9_]/.test(stem)) strip(stem.slice(4));
  return [...new Set(out)];
}

/** Names to try, group by group, when no file has one of `subjectNamesFor`: subjects with another extension. */
export function fallbackSubjectNamesFor(name: string): string[][] {
  const { ext } = splitName(name);
  const names = subjectNamesFor(name);
  if (JS_EXT.test(ext) && names.length) return [withExts(names.slice(0, 1), [".cts", ".cjs"])];
  // The source file rather than its header, which is the subject of header-only code.
  if (isCFile(ext) && names.length) return [withExts(names, C_SOURCE_EXTS), withExts(names, C_HEADER_EXTS)];
  return [];
}

/** Python test method names a subject method `name` gets (`foo` → `test_foo`). */
export function testMethodNamesFor(name: string): string[] {
  const base = name === "__init__" ? "init" : name;
  return [base.startsWith("test_") ? base : `test_${base}`];
}

/** Python subject method names a test method `name` may test (`test_foo` → `foo`). */
export function subjectMethodNamesFor(name: string): string[] {
  if (!name.startsWith("test_") || name.length <= 5) return [];
  const base = name.slice(5);
  return base === "init" ? ["init", "__init__"] : [base];
}

/** Python test class names for a subject class (`TaskList` → `TestTaskList`, `TaskListTest`). */
export function testClassNamesFor(name: string): string[] {
  return [...new Set([`Test${name}`, `${name}Test`])];
}

/** Subject class names for a Python test class (`TestTaskList` → `TaskList`). */
export function subjectClassNamesFor(name: string): string[] {
  const out: string[] = [];
  if (name.startsWith("Test") && name.length > 4) out.push(name.slice(4));
  for (const suffix of ["Tests", "Test"])
    if (name.endsWith(suffix) && name.length > suffix.length) out.push(name.slice(0, -suffix.length));
  return [...new Set(out)];
}

/** Common leading path segments of two `/`-separated paths. */
function sharedPrefix(a: string, b: string): number {
  const x = a.split("/");
  const y = b.split("/");
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

/**
 * Orders candidate paths for `from`: the mirrored package (same path below
 * its root) first, then the closest in the tree.
 */
export function rankCandidates(
  from: string,
  candidates: readonly string[],
  relBelowRoot: (path: string) => string | null,
): string[] {
  const own = relBelowRoot(from);
  const ownDir = own === null ? null : own.slice(0, Math.max(own.lastIndexOf("/"), 0));
  const score = (p: string) => {
    const rel = relBelowRoot(p);
    const dir = rel === null ? null : rel.slice(0, Math.max(rel.lastIndexOf("/"), 0));
    return (ownDir !== null && dir === ownDir ? 1000 : 0) + sharedPrefix(from, p);
  };
  return [...candidates].sort((a, b) => score(b) - score(a) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Offset of the `#[cfg(test)]` module of a Rust file, if any. */
export function rustTestModuleOffset(text: string): number | null {
  const m = /#\[cfg\(test\)\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+/.exec(text);
  return m ? m.index : null;
}

/** The name a new test of `name` gets (without directory), by convention. */
export function newTestName(name: string): string {
  return testNamesFor(name)[0]!;
}
