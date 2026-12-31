/**
 * Last known result per test, across runs, for the gutter ▶ icons: like IDEA, a
 * test (or suite) that failed last time shows a red run icon, a passed one green.
 * Results are matched to gutter targets by their test path (the trailing name
 * parts), plus the file for frameworks whose results are rooted at the file (or its module).
 */
import { jvmMethodName } from "./jvm";
import { nodeStatus, type TestNode, type TestResults } from "./results";
import type { TestStatus } from "./types";

export type TestState = "passed" | "failed";

interface Entry {
  path: string[];
  state: TestState;
  /** The recording it is from, counted up. */
  run: number;
  /** Where the test is, for results that say it. */
  file?: string;
}

const SEP = "\u0000";
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let version = 0;
let lastRun = 0;
const stateCache = new Map<string, TestState | null>();
const STATE_CACHE_LIMIT = 1024;

export function testStatesVersion(): number {
  return version;
}

export function onTestStatesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function toState(s: TestStatus | null): TestState | null {
  return s === "passed" || s === "failed" ? s : null;
}

/**
 * The test a title belongs to when several may have it: the one whose printed tags the others all have too.
 * Undefined when there is none: of `adds @a` and `adds @b`, either may be titled `adds`.
 */
function closestToTitle(candidates: readonly TestNode[]): TestNode | undefined {
  const within = (a: string, b: string) => {
    const words = b.split(" ");
    return a.split(" ").every((word) => words.includes(word));
  };
  return candidates.find((n) => candidates.every((other) => other === n || within(n.name, other.name)));
}

/** Records the outcome of every finished test and suite of a run (newer runs win). */
export function recordTestStates(results: Pick<TestResults, "roots">) {
  stateCache.clear();
  let changed = false;
  const run = ++lastRun;
  const visit = (nodes: readonly TestNode[]) => {
    const titled = new Map<string, TestNode[]>();
    for (const node of nodes)
      for (const title of [node.name, ...(node.titles ?? [])]) titled.set(title, [...(titled.get(title) ?? []), node]);
    for (const [title, candidates] of titled) {
      const node = closestToTitle(candidates);
      const state = node && toState(nodeStatus(node));
      if (!state) continue;
      const path = [...node.path.slice(0, -1), title];
      const key = path.join(SEP);
      const old = entries.get(key);
      // With other results recorded since, it may be the newest of its target again.
      if (old?.state !== state || old.run < run - 1) changed = true;
      const file = node.location?.resolve === "path" ? node.location.path : undefined;
      entries.set(key, { path, state, run, file });
    }
    for (const node of nodes) visit(node.children);
  };
  visit(results.roots);
  if (!changed) return;
  version++;
  for (const l of listeners) l();
}

export function clearTestStates() {
  stateCache.clear();
  if (!entries.size) return;
  entries.clear();
  version++;
  for (const l of listeners) l();
}

/**
 * `name()`, `name(int)`, `test_x[param]` → `name` / `test_x`. A JVM name loses only its parameter types
 * (`jvmMethodName`) and a JUnit 4 parameter set: `parse (empty input)` is a Kotlin or Spock test of its own.
 */
const norm = (s: string, jvm: boolean) =>
  (jvm ? jvmMethodName(s).replace(/\s*\[.*\]$/, "") : s.replace(/\s*(\(.*\)|\[.*\])$/, "")).trim();

/** What Vitest prints after a name: `2ms (retry x1)`, `(repeat x2)`, and the test count of a suite, `(3)`. */
const REPORTED_RE = /(?: \d+(?:\.\d+)?m?s)?(?: \((?:(?:retry|repeat) x)?\d+\))+$/;
/** CTest's `TEST_SUFFIX`: `adds [asan]`. */
const SUFFIX_RE = /\s*(?:\([^()]*\)|\[[^[\]]*\])$/;
/** The end of a title that reads as the duration Jest prints after it: `waits (500 ms)`. */
const DURATION_RE = /\s+\(\d+(?:\.\d+)?\s?m?s\)$/;
/** Filled in per run: `adds (%i)`, `adds ($a)`, `adds ($#)` in a table; `adds (${a})`, Ruby's `adds (#{a})` in a string. */
const PLACEHOLDER_RE = /%[sdifjoOp#$%]|\$[\w{#]|#\{/;

/** Whether a result has the title as its name, which CTest's `TEST_PREFIX` may qualify (`unit.adds`) when it has no file. */
const sameTitle = (name: string, title: string, rooted: boolean) =>
  name === title || (!rooted && name.endsWith(`.${title}`));

/** Whether a result that isn't named exactly like the title can still be its test: `parse (a)` is not `parse (b)`. */
function titleMatches(a: string, b: string, rooted: boolean): boolean {
  if (sameTitle(a, b, rooted) || a.replace(REPORTED_RE, "") === b || a === b.replace(DURATION_RE, "")) return true;
  if (PLACEHOLDER_RE.test(b) && norm(a, false) === norm(b, false)) return true;
  return !rooted && sameTitle(a.replace(SUFFIX_RE, ""), b, rooted);
}

function segmentMatches(result: string, target: string, jvm: boolean): boolean {
  const a = norm(result, jvm);
  const b = norm(target, jvm);
  // JVM results name the class by its fully qualified name, gutter targets by the simple one.
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

const cleanPath = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");

const stemOf = (p: string) => p.replace(/.*\//, "").replace(/\.[^.]+$/, "");

function sameFile(resultRoot: string, relPath: string): boolean {
  const b = cleanPath(relPath);
  // unittest / Django results are rooted at the dotted module (`polls.tests`).
  if (
    /^[\p{L}_][\p{L}\p{N}_]*(\.[\p{L}_][\p{L}\p{N}_]*)*$/u.test(resultRoot) &&
    !resultRoot.endsWith(".py") &&
    b.endsWith(".py")
  ) {
    const module = resultRoot.replace(/\./g, "/");
    return [`${module}.py`, `${module}/__init__.py`].some((f) => b === f || b.endsWith(`/${f}`));
  }
  // Zig results are rooted at the module stem (`tally` for `src/tally.zig`).
  if (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(resultRoot) && stemOf(b) === resultRoot) return true;
  const a = cleanPath(resultRoot);
  return a === b || b.endsWith(`/${a}`) || a.endsWith(`/${b}`);
}

export interface StateQuery {
  /** Test path of the gutter target (describe chain, module path, `[Class, method]`…). */
  path: string[];
  /** Project-relative path of the file, checked when results are rooted at their file. */
  file?: string;
  /** A test in a JVM language (Java, Kotlin, Groovy, Scala). */
  jvm?: boolean;
  /** Tests are named by text (`test("parse (a)")`) rather than by an identifier that results add parameters to. */
  titles?: boolean;
  /**
   * Ruby: matches the `Class#method` results of a Minitest `describe` group or `it` example, or of a Rails
   * `test "…"`, in place of `path`. Other files have groups of the same name, so a result located outside
   * `file` is not theirs. Without `file` it is one test, whose number changes with the tests above it: only
   * its newest result counts, unless it is `several` tests, of one interpolated title.
   */
  spec?: { names: RegExp; file?: string; several?: boolean };
  /** C++: matches the full names of the tests a parameterized, typed or template test registers, in place of `path`. */
  instances?: RegExp;
}

/** Whether a result's test path is the gutter target's; `exact`: with the very titles of the source. */
export function matchesTarget(
  result: string[],
  { path, file, jvm = false, titles, spec, instances }: StateQuery,
  exact = false,
): boolean {
  if (spec) return result.length === 2 && spec.names.test(result.join("#"));
  // GoogleTest results are `[Suite, Name]`; Catch2 and doctest put the name last, under the executable or suite.
  if (instances) return result.length >= path.length && instances.test(result.slice(-path.length).join("."));
  if (!path.length || result.length < path.length) return false;
  const offset = result.length - path.length;
  const matches = (r: string, p: string) => {
    if (!titles) return segmentMatches(r, p, jvm);
    return (exact ? sameTitle : titleMatches)(r.trim(), p.trim(), file !== undefined);
  };
  if (!path.every((p, i) => matches(result[offset + i]!, p))) return false;
  return file === undefined || (offset > 0 && sameFile(result[0]!, file));
}

function stateQueryKey(q: StateQuery): string {
  return JSON.stringify([
    q.path,
    q.file ?? null,
    !!q.jvm,
    !!q.titles,
    q.spec ? [q.spec.names.source, q.spec.names.flags, q.spec.file ?? null, !!q.spec.several] : null,
    q.instances ? [q.instances.source, q.instances.flags] : null,
  ]);
}

function computeTestState(query: StateQuery): TestState | null {
  if (!query.path.length) return null;
  const { spec } = query;
  const stateOf = (exact: boolean): TestState | null => {
    let passed = false;
    let newest: Entry | null = null;
    for (const e of entries.values()) {
      if (!matchesTarget(e.path, query, exact)) continue;
      if (spec?.file && e.file && !sameFile(e.file, spec.file)) continue;
      if (spec && !spec.file && !spec.several) {
        if (!newest || e.run > newest.run || (e.run === newest.run && e.state === "failed")) newest = e;
        continue;
      }
      if (e.state === "failed") return "failed";
      passed = true;
    }
    return newest?.state ?? (passed ? "passed" : null);
  };
  // `sizes (big)` may be `sizes` with a suffix, unless there is a result for `sizes` itself.
  return (query.titles ? stateOf(true) : null) ?? stateOf(false);
}

/**
 * Last state of a gutter target: failed when any matching result failed (a
 * parameterised test failed for one of its parameters), else passed.
 */
export function testState(query: StateQuery): TestState | null {
  if (!query.path.length) return null;
  const re = query.spec?.names ?? query.instances;
  if (re && (re.global || re.sticky)) return computeTestState(query);
  const key = stateQueryKey(query);
  const cached = stateCache.get(key);
  if (cached !== undefined) return cached;
  const state = computeTestState(query);
  if (stateCache.size >= STATE_CACHE_LIMIT) stateCache.clear();
  stateCache.set(key, state);
  return state;
}
