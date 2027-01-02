/**
 * Run targets inside a file, for the gutter ▶ icons and "Run test" code lenses:
 * `fn main`, `#[test]` functions and `mod tests`, JS/TS `test`/`it`/`describe`,
 * pytest `def test_*` / `class Test*`, unittest `TestCase` subclasses, Go `func TestX(t *testing.T)`,
 * JUnit `@Test`, Minitest / Test::Unit classes, modules holding them and `def test_*`.
 * Line-based regex detection (cheap, no parser), plus the run configuration for
 * one target derived from the project's detected test configurations.
 */
import { inTripleQuotes, pythonBodyLine, pythonTargets } from "./pythonTargets";
import { goTargets } from "./goTargets";
import { csharpTargets } from "./csharpTargets";
import { jsTargets } from "./jsTargets";
import { spockFilter, spockTargets } from "./spockTargets";
import { formatArgs } from "./configs";
import type { RunConfig } from "@/platform/ipc";
import { applicationConfig, isPlainJava, junitRunnerConfig, jvmTestConfig, runsJunitInIde } from "./application";
import { goTestParts, withoutGoSelection } from "./goArguments";
import { cargoDirTarget, contextConfig, doctestConfig, relToCwd, testConfigFor } from "./context";
import { djangoLabel, djangoTestsOf } from "./djangoTypes";
import { unittestAt, unittestSelection } from "./testing/pythonUnittest";
import { scalaClassBody, scalaSpecs } from "./scalaSpecs";
import { scanJvmTargets, simpleClassName, stripCommentsAndStrings } from "./jvmTargets";
import { escapeRegExp } from "./testing/rerun";
import { pestFilter, phpunitArgs, phpunitFilter } from "./testing/phpunit";
import { frameworkFor } from "./testing";
import { blankSwift } from "./swiftSource";
import {
  railsTest,
  railsTestPattern,
  rubyHeredocLines,
  specExample,
  specExamplePattern,
  specGroup,
  specGroupPattern,
  type SpecName,
} from "./minitestSpecs";
import { withNodeTestNamePattern } from "./testing/nodeTest";
import { cargoBenchArgs, cargoTargetArgs } from "./testing/cargoRerun";
import { cypressSelection, cypressSpecs } from "./testing/cypress";

export type TargetKind = "main" | "test" | "suite" | "generate";

export interface RunTarget {
  /** 0-based line of the declaration. */
  line: number;
  /** 0-based last line of the declaration, when its title is below `line` (after an `it.each` table). */
  endLine?: number;
  kind: TargetKind;
  /** Display name (`adds_numbers`, `math > adds`). */
  name: string;
  /** Test path: Rust module path, describe chain, Python class chain… (framework specific). */
  path: string[];
  /** Name pattern contains printf placeholders / template parts (`test.each`). */
  parameterized?: boolean;
  /** JVM: binary name of the class (main class, test class). */
  className?: string;
  /** JVM: a `@SpringBootApplication` main class. */
  spring?: boolean;
  /** Python: a unittest `TestCase` subclass or one of its methods (what Django's runner can run). */
  unittest?: boolean;
  /** Python: the docstring examples of a module, class or function (run with doctest). */
  doctest?: boolean;
  /** Ruby: a `module` suite, which runs the tests of every class declared inside it. */
  rubyModule?: boolean;
  /** Ruby: regexp source over the `Class#method` names of a Minitest `describe` group or `it` example. */
  rubySpec?: string;
  /** Ruby: regexp source over the `Class#method` names a Rails `test "…"` of a test class can have. */
  rubyTest?: string;
  /** C++: regexp source over the full names of the tests a parameterized, typed or template test registers. */
  cppInstances?: string;
  /** Rust: a `#[bench]` function, or a module whose tests are all benchmarks (run with `cargo bench`). */
  bench?: boolean;
  pest?: boolean;
  /** JVM: a JUnit `@Test` method (sbt's JUnit interfaces select one test by its name). */
  junit?: boolean;
  scalaFramework?: "munit" | "scalatest";
  /** Groovy: a Spock specification or one of its feature methods. */
  spock?: boolean;
  /** ScalaTest's spec styles: the full names of the tests a test or scope (`"A Stack" when {`) runs. */
  scalaTests?: string[];
}

/** Above this size we skip detection (generated / minified files). */
export const MAX_SCAN = 400_000;

type Lang = "rust" | "js" | "python" | "php" | "go" | "jvm" | "ruby" | "csharp" | null;

export function targetLanguage(relPath: string): Lang {
  if (/\.cs$/i.test(relPath)) return "csharp";
  if (/\.rs$/.test(relPath)) return "rust";
  if (/\.[cm]?[jt]sx?$/.test(relPath)) return "js";
  if (/\.py$/.test(relPath)) return "python";
  if (/\.php$/.test(relPath)) return "php";
  if (/\.go$/.test(relPath)) return "go";
  if (/\.(java|kt|kts|scala|groovy)$/.test(relPath)) return "jvm";
  if (/\.rb$/.test(relPath)) return "ruby";
  return null;
}

const indentOf = (s: string) => /^\s*/.exec(s)![0].replace(/\t/g, "    ").length;

/** Strips string literals and line comments (rough) so braces inside them don't count. */
function codeOnly(line: string): string {
  return line
    .replace(/\/\/.*$/, "")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)'/g, "''");
}

function rustModulePrefix(relPath: string): string[] {
  const m = /(?:^|\/)src\/(.+)\.rs$/.exec(relPath);
  if (!m) return [];
  const parts = m[1]!.split("/");
  const last = parts[parts.length - 1];
  if (parts.length === 1 && (last === "lib" || last === "main")) return [];
  if (parts[0] === "bin") return [];
  if (last === "mod") parts.pop();
  return parts;
}

const RUST_TEST_ATTR = /^#\[(?:(?:[\w:]+::)?(?:test|rstest)|test_case(?:::\w+)?)\s*[\](]/;
const RUST_BENCH_ATTR = /^#\[\s*bench\s*\]/;
const RUST_FN = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)/;
/** The start of an item, which no line inside an attribute's arguments looks like. */
const RUST_ITEM =
  /^(?:pub\b|impl\b|(?:async|unsafe)\s+(?:extern|fn|unsafe)\b|(?:const|enum|extern|fn|mod|static|struct|trait|type|use)\s+[\w$":])/;
const RUST_MOD = /^(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*\{/;

function rustTargets(
  lines: string[],
  relPath: string,
  cargoRoots: readonly string[],
  cargoEntryPoint: boolean | undefined,
): RunTarget[] {
  const out: RunTarget[] = [];
  const prefix = cargoEntryPoint ? [] : rustModulePrefix(relPath);
  const main =
    cargoEntryPoint === undefined
      ? /(?:^|\/)(?:src\/main|src\/bin\/[^/]+|examples\/[^/]+)\.rs$/.test(relPath) ||
        ["bin", "example"].includes(cargoDirTarget(relPath, cargoRoots)?.kind ?? "")
      : cargoEntryPoint;
  const mods: Array<{ name: string; depth: number }> = [];
  let depth = 0;
  let pendingTest = false;
  let pendingBench = false;
  let pendingCfgTest = false;
  /** Unclosed `[` of an attribute that spans lines. */
  let brackets = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const line = codeOnly(raw);
    const trimmed = line.trim();
    // The attribute above was never closed.
    if (trimmed.startsWith("#[") || RUST_ITEM.test(trimmed)) brackets = 0;
    /** The line after its leading attributes. */
    let item = trimmed;
    while (brackets > 0 || item.startsWith("#[")) {
      if (!brackets && RUST_TEST_ATTR.test(item)) pendingTest = true;
      if (!brackets && RUST_BENCH_ATTR.test(item)) pendingBench = true;
      if (!brackets && /^#\[cfg\(test\)\]/.test(item)) pendingCfgTest = true;
      let end = 0;
      while (end < item.length) {
        const ch = item[end++];
        if (ch === "[") brackets++;
        else if (ch === "]" && --brackets === 0) break;
      }
      item = item.slice(end).trimStart();
      if (!item) break;
    }
    const fn = RUST_FN.exec(item);
    const mod = RUST_MOD.exec(item);
    if (fn) {
      const modPath = [...prefix, ...mods.map((m) => m.name)];
      const test = { line: i, kind: "test" as const, name: fn[1]!, path: [...modPath, fn[1]!] };
      if (pendingBench) out.push({ ...test, bench: true });
      else if (pendingTest) out.push(test);
      else if (fn[1] === "main" && depth === 0 && main) out.push({ line: i, kind: "main", name: "main", path: [] });
      pendingTest = false;
      pendingBench = false;
      pendingCfgTest = false;
    } else if (mod) {
      const modPath = [...prefix, ...mods.map((m) => m.name), mod[1]!];
      if (pendingCfgTest || mod[1] === "tests") out.push({ line: i, kind: "suite", name: mod[1]!, path: modPath });
      mods.push({ name: mod[1]!, depth });
      pendingTest = false;
      pendingBench = false;
      pendingCfgTest = false;
    } else if (RUST_ITEM.test(item) || (item && item === trimmed && !item.startsWith("//"))) {
      pendingTest = false;
      pendingBench = false;
      if (!/^#/.test(item)) pendingCfgTest = false;
    }
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        while (mods.length && mods[mods.length - 1]!.depth >= depth) mods.pop();
      }
    }
  }
  return out.flatMap((t) => {
    if (t.kind !== "suite") return [t];
    const tests = out.filter(
      (o) => o.kind === "test" && o.path.length > t.path.length && t.path.every((p, k) => o.path[k] === p),
    );
    // A suite that contains no tests is noise.
    if (!tests.length) return [];
    return [tests.every((o) => o.bench) ? { ...t, bench: true } : t];
  });
}

const PHP_STRING = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g;
const PHP_TEST_ATTRIBUTE = /#\[\s*(?:\\?PHPUnit\\Framework\\Attributes\\)?Test\s*[\],(]/;
const PHP_ATTRIBUTES = /^\s*(?:#\[(?:[^[\]]|\[(?:[^[\]]|\[[^\]]*\])*\])*\]\s*)+/;

/**
 * PHPUnit: classes named `*Test` / extending `TestCase`, and `test*` methods or `#[Test]` / `@test` ones.
 * `source` is the text after {@link phpSource}; `@test` is read from `lines`, as it is in a comment.
 */
function phpTargets(lines: string[], source: string): RunTarget[] {
  const out: RunTarget[] = [];
  const code = source.replace(PHP_STRING, '""').split("\n");
  let cls: string | null = null;
  let marked = false;
  let depth = 0;
  let members = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = code[i]!.replace(PHP_ATTRIBUTES, "");
    const outer = depth;
    for (const brace of line.match(/[{}]/g) ?? []) depth += brace === "{" ? 1 : -1;
    const c = /^\s*(?:final\s+|abstract\s+|readonly\s+)*class\s+(\w+)(?:\s+extends\s+([\w\\]+))?/.exec(line);
    if (c) {
      const test = /Test$|TestCase$/.test(c[1]!) || /TestCase$/.test(c[2] ?? "");
      cls = test && !/^\s*abstract\b/.test(line) ? c[1]! : null;
      if (cls) out.push({ line: i, kind: "suite", name: cls, path: [cls] });
      marked = false;
      members = outer + 1;
      if (depth === outer && line.includes("}")) cls = null;
      continue;
    }
    if (!cls) continue;
    if (PHP_TEST_ATTRIBUTE.test(code[i]!) || /@test\b/.test(lines[i]!)) marked = true;
    const m = /^\s*(?:(?:final|static)\s+)*(public\s+)?(?:(?:final|static)\s+)*function\s+(\w+)\s*\(/.exec(line);
    // A method without a modifier is public too; deeper in the body the same line is a nested function.
    if (m && (m[1] || outer === members) && (marked || /^test/.test(m[2]!)))
      out.push({ line: i, kind: "test", name: `${cls}::${m[2]}`, path: [cls, m[2]!] });
    if (m || /^\s*(?:(?:final|static)\s+)*(?:public|private|protected|function|const)\b|[;{}]/.test(line))
      marked = false;
    if (outer >= members && depth < members) cls = null;
  }
  return out;
}

const PEST_RE = /^(\s*)(describe|test|it)\s*\(\s*(['"])((?:\\.|(?!\3).)*)\3/;
const ARCH_RE = /^([ \t]*)(arch)\s*\(\s*(['"])((?:\\.|(?!\3)[^\\\r\n])*)\3\s*[,)]/;

const PHP_DYNAMIC_NAME = /(^|[^\\])(?:\\\\)*(?:\$[a-zA-Z_{\u0080-\uffff]|\\(?:[nrtvef0-7]|[xX][\da-fA-F]|u\{))/;

/** Keep line numbers and single-line literals, skipping comments, document strings and inline HTML. */
function phpSource(text: string): string {
  const tokens =
    /'[^'\\]*(?:\\[\s\S][^'\\]*)*'?|"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|(?:\/\/|#(?!\[))(?:(?!\?>).)*|\/\*[\s\S]*?(?:\*\/|$)|\?>[\s\S]*?(?:<\?(?:[pP][hH][pP]|=)|$)|<<<[ \t]*['"]?([\w\u0080-\uffff]+)['"]?\r?\n/g;
  const label = /^[ \t]*([\w\u0080-\uffff]+)/gm;
  let source = "";
  let start = 0;
  let token;
  while ((token = tokens.exec(text))) {
    if (/^['"]/.test(token[0]) && !token[0].includes("\n")) continue;
    if (token[1]) {
      label.lastIndex = tokens.lastIndex;
      let word;
      while ((word = label.exec(text)) && word[1] !== token[1]) continue;
      tokens.lastIndex = word ? label.lastIndex : text.length;
    }
    source += text.slice(start, token.index) + " " + text.slice(token.index, tokens.lastIndex).replace(/[^\n]+/g, "");
    start = tokens.lastIndex;
  }
  return source + text.slice(start);
}

function pestTargets(source: string): RunTarget[] {
  const out: RunTarget[] = [];
  const stack: Array<{ indent: number; name: string }> = [];
  const lines = source.split("\n");
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = PEST_RE.exec(lines[i]!) ?? ARCH_RE.exec(source.slice(offset));
    offset += lines[i]!.length + 1;
    if (!m) continue;
    if (m[2] === "arch" && m[3] === '"' && PHP_DYNAMIC_NAME.test(m[4]!)) continue;
    const indent = indentOf(m[1]!);
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const text = m[4]!.replace(m[3] === "'" ? /\\(['\\])/g : /\\(["\\$])/g, "$1");
    const describes = stack.map((s) => s.name);
    if (m[2] === "describe") {
      const path = [...describes, text];
      out.push({ line: i, kind: "suite", name: path.join(" → "), path, pest: true });
      stack.push({ indent, name: text });
    } else {
      const path = [...describes, m[2] === "it" ? `it ${text}` : text];
      out.push({ line: i, kind: "test", name: path.join(" → "), path, pest: true });
    }
  }
  return out;
}

/** Whether the docstring starting at or after line `from` holds `>>>` examples. */
function docstringHasExamples(lines: readonly string[], from: number): boolean {
  let i = from;
  while (i < lines.length && (!lines[i]!.trim() || /^\s*#/.test(lines[i]!))) i++;
  const open = /^\s*[rRuU]?("""|''')/.exec(lines[i] ?? "");
  if (!open) return false;
  const quote = open[1]!;
  for (let j = i; j < lines.length; j++) {
    const body = j === i ? lines[j]!.slice(open[0].length) : lines[j]!;
    if (/^\s*>>>(\s|$)/.test(body)) return true;
    if (body.includes(quote)) return false;
  }
  return false;
}

/**
 * Docstrings with `>>>` examples, as doctest finds them: the module's, and those of classes and
 * functions at module level or in classes (not in functions). The path is the qualified name.
 */
function pythonDoctestTargets(lines: string[], strings = inTripleQuotes(lines)): RunTarget[] {
  const out: RunTarget[] = [];
  const first = lines.findIndex((l) => l.trim() && !/^\s*#/.test(l));
  if (first >= 0 && docstringHasExamples(lines, first))
    out.push({ line: first, kind: "suite", name: "module", path: [], doctest: true });
  const scopes: Array<{ indent: number; name: string; cls: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // Lines of a string (a docstring, SQL…) are neither headers nor the end of a scope.
    if (strings[i] || !line.trim() || /^\s*#/.test(line)) continue;
    const indent = indentOf(line);
    while (scopes.length && scopes[scopes.length - 1]!.indent >= indent) scopes.pop();
    const m = /^\s*(?:async\s+)?(def|class)\s+([\p{XID_Start}_]\p{XID_Continue}*)/u.exec(line);
    if (!m) continue;
    const cls = m[1] === "class";
    const reachable = scopes.every((s) => s.cls);
    scopes.push({ indent, name: m[2]!, cls });
    const body = pythonBodyLine(lines, i);
    if (reachable && body >= 0 && docstringHasExamples(lines, body)) {
      // One segment, as the results name the object (`[file, "Stock.take", example]`), so the icon shows its state.
      const name = scopes.map((s) => s.name).join(".");
      out.push({ line: i, kind: cls ? "suite" : "test", name, path: [name], doctest: true });
    }
  }
  return out;
}

/** Whether a Python module has docstrings with examples that doctest runs. */
export const hasDoctests = (content: string) => pythonDoctestTargets(content.split("\n")).length > 0;

/** A class that holds Minitest / Test::Unit tests: by its superclass or its name. */
const isRubyTestClass = (name: string, superclass: string | undefined) =>
  /(Test|TestCase|Spec)$/.test(superclass ?? "") || /Tests?(Case)?$/.test(name.split("::").pop()!);

/**
 * Minitest / Test::Unit: test classes, the modules that hold them (run together) and their
 * `def test_*` methods (ActiveSupport's `test "does x" do` is `test_does_x`). Frames are tracked
 * by indentation, as Python's are. Results name a class by its full name (`Outer::InnerTest`).
 * With `specs`, Minitest's `describe` groups and their `it` examples too.
 */
function rubyTargets(lines: string[], specs: boolean): RunTarget[] {
  const frames: Array<{
    indent: number;
    name: string;
    test: boolean;
    at: number;
    hasTests: boolean;
    /** A `describe` group: its full name, null when it is only known at run time. */
    group?: SpecName | null;
    /** A test class with examples: the regexp sources of the names they run under. */
    specs?: string[];
  }> = [];
  const out: Array<RunTarget & { frame?: (typeof frames)[number] }> = [];
  // Groups are no namespace for the constants declared inside them.
  const fullName = () =>
    frames
      .filter((f) => f.group === undefined)
      .map((f) => f.name)
      .join("::");
  const text = rubyHeredocLines(lines);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line) || text.has(i)) continue;
    const indent = indentOf(line);
    while (frames.length && frames[frames.length - 1]!.indent >= indent) frames.pop();
    const decl = /^\s*(class|module)\s+([A-Z]\w*(?:::[A-Z]\w*)*)(?:\s*<\s*([\w:]+))?/.exec(line);
    if (decl) {
      const test = decl[1] === "class" && isRubyTestClass(decl[2]!, decl[3]);
      const frame = { indent, name: decl[2]!, test, at: i, hasTests: false };
      frames.push(frame);
      out.push({
        line: i,
        kind: "suite",
        name: fullName(),
        path: [fullName()],
        ...(decl[1] === "module" ? { rubyModule: true } : {}),
        frame,
      });
      continue;
    }
    const owner = frames[frames.length - 1];
    const group = specs
      ? specGroup(
          line,
          frames.filter((f) => f.group === undefined && !f.test).map((f) => f.name),
        )
      : null;
    if (group) {
      let name = group.name;
      if (name && owner?.group !== undefined)
        name = owner.group && {
          text: `${owner.group.text}::${name.text}`,
          source: `${owner.group.source}::${name.source}`,
        };
      else if (name && owner?.test) {
        // Minitest before 5.25.2 leaves the class out of the name.
        (owner.specs ??= [fullName()]).push(name.source);
        name = { text: `${fullName()}::${name.text}`, source: `(?:${fullName()}::)?${name.source}` };
      }
      const frame = { indent, name: "", test: false, at: i, hasTests: false, group: name };
      frames.push(frame);
      if (name)
        out.push({
          line: i,
          kind: "suite",
          name: name.text,
          path: [name.text],
          rubySpec: specGroupPattern(name.source),
          frame,
        });
      continue;
    }
    const example = specs && owner && (owner.group || owner.test) ? specExample(line, !!owner.group) : null;
    if (example) {
      // The names of groups leave out the modules around them, so those can't run the examples.
      const cls = frames.findLastIndex((f) => f.test);
      frames.forEach((f, at) => (f.hasTests ||= f.group !== undefined || at <= cls));
      if (cls >= 0) frames[cls]!.specs ??= [fullName()];
      if (example === "unnamed") continue;
      const holder = owner!.group ?? { text: fullName(), source: fullName() };
      out.push({
        line: i,
        kind: "test",
        name: `${holder.text}#${example.text}`,
        path: [holder.text, example.text],
        rubySpec: specExamplePattern(holder.source, example),
      });
      continue;
    }
    if (!owner?.test) continue;
    const test = railsTest(line);
    const method = /^\s*def\s+(test_\w*[?!]?)/.exec(line)?.[1];
    if (!test && (!method || method === "test_")) continue;
    for (const f of frames) f.hasTests ||= f.group === undefined;
    if (test === "unnamed") continue;
    const name = test ? `test_${test.text.replace(/\s+/g, "_")}` : method!;
    out.push({
      line: i,
      kind: "test",
      name: `${fullName()}#${name}`,
      path: [fullName(), name],
      ...(test && { rubyTest: railsTestPattern(fullName(), test) }),
    });
  }
  // A class or module that holds no tests is noise.
  return out
    .filter((t) => t.kind !== "suite" || t.frame?.hasTests)
    .map(({ frame, ...t }) => (frame?.specs ? { ...t, rubySpec: specGroupPattern(...frame.specs) } : t));
}

/**
 * Minitest takes text between two slashes as a regexp, and rake puts TESTOPTS on a shell command line:
 * inside double quotes `sh` and `cmd` leave `^`, `$/` and `\x` alone.
 */
const rubyRegexpFilter = (source: string, shell: boolean) => (shell ? `"/${source}/"` : `/${source}/`);

/** Java / Kotlin: classes and methods with binary class names (see `jvmTargets.ts`). */
function javaKotlinTargets(text: string, relPath: string): RunTarget[] {
  return scanJvmTargets(text, relPath, /\.kts?$/.test(relPath)).map((t): RunTarget => {
    const simple = simpleClassName(t.className);
    switch (t.kind) {
      case "main":
        return {
          line: t.line,
          kind: "main",
          name: simple,
          path: [t.className],
          className: t.className,
          spring: t.spring,
        };
      case "suite":
        return { line: t.line, kind: "suite", name: simple, path: [t.className], className: t.className };
      default:
        return {
          line: t.line,
          kind: "test",
          name: `${simple}.${t.method}`,
          path: [t.className, t.method!],
          className: t.className,
        };
    }
  });
}

/** Groovy: line-based (JUnit-style annotations; Spock specifications are in `spockTargets.ts`). */
function jvmTargets(lines: string[], relPath: string): RunTarget[] {
  const out: RunTarget[] = [];
  const stem = (relPath.split("/").pop() ?? relPath).replace(/\.[^.]+$/, "");
  let pendingTest = false;
  let classLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (/^@(?:Test|ParameterizedTest|RepeatedTest|TestFactory)\b/.test(trimmed)) {
      pendingTest = true;
      if (/\bfun\b|\bvoid\b/.test(trimmed)) {
        /* annotation and declaration on one line: fall through */
      } else continue;
    }
    if (classLine < 0 && new RegExp(String.raw`\b(?:class|object)\s+${escapeRegExp(stem)}\b`).test(trimmed))
      classLine = i;
    const method = /\bfun\s+(?:`([^`]+)`|(\w+))\s*\(/.exec(trimmed) ?? /\bvoid\s+(\w+)\s*\(/.exec(trimmed) ?? null;
    if (method) {
      const name = method[1] ?? method[2]!;
      if (pendingTest) out.push({ line: i, kind: "test", name: `${stem}.${name}`, path: [stem, name] });
      else if (name === "main" && (/\bstatic\b/.test(trimmed) || /^fun\s+main\s*\(/.test(trimmed)))
        out.push({ line: i, kind: "main", name: "main", path: [] });
      pendingTest = false;
    } else if (trimmed && !trimmed.startsWith("@") && !trimmed.startsWith("//")) {
      pendingTest = false;
    }
  }
  if (classLine >= 0 && out.some((t) => t.kind === "test"))
    out.unshift({ line: classLine, kind: "suite", name: stem, path: [stem] });
  return out;
}

/**
 * Scala: line-based like Groovy's, plus the test styles sbt runs — JUnit `@Test def`s and
 * `test("name")` suites (ScalaTest's FunSuite and MUnit's FunSuite share that form). ScalaTest's
 * spec styles nest and wrap, so `scalaSpecs` reads them.
 * Keep the owning class and framework on each target: a source file can contain several suites.
 */
function scalaTargets(lines: string[]): RunTarget[] {
  const out: RunTarget[] = [];
  const text = lines.join("\n");
  const masked = stripCommentsAndStrings(text);
  const code = masked.split("\n");
  let offset = 0;
  let pkg = "";
  let imports = "";
  let suite: RunTarget | undefined;
  let pendingTest = false;
  let depth = 0;
  let bodyDepth = 0;
  /** Lines before this offset are the rest of a suite's heading, or a class nested in an indented body. */
  let skipTo = 0;
  for (let i = 0; i < code.length; i++) {
    const line = code[i]!;
    const start = offset;
    offset += line.length + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const before = depth;
    for (const ch of trimmed) depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
    if (before === 0) {
      const part = /^package\s+(?:object\s+)?([\w.]+)/.exec(trimmed);
      if (part) pkg += part[1] + ".";
      if (trimmed.startsWith("import ")) imports += trimmed + "\n";
    }
    if (start < skipTo) continue;
    if (suite && (before < bodyDepth || (!bodyDepth && indentOf(line) <= indentOf(code[suite.line]!))))
      suite = undefined;
    const decl =
      /^(?:@[\w.]+(?:\[[^[\]]*\])?(?:\((?:[^()]|\([^()]*\))*\))?\s+)*(?:(?:final|sealed|private|open)\s+)*(?:class|object)\s+(\w+)\b/.exec(
        trimmed,
      );
    if (decl && before === 0) {
      const heading = start + line.search(/\S/);
      const body = scalaClassBody(masked, heading);
      if (suite) {
        skipTo = body?.end ?? 0;
        continue;
      }
      const name = decl[1]!;
      const bodyStart = body?.start ?? 0;
      skipTo = bodyStart;
      bodyDepth = bodyStart < offset ? depth : masked[bodyStart - 1] === "{" ? 1 : 0;
      pendingTest = false;
      const base = /\bextends\s+([\w.]+)/.exec(masked.slice(heading, Math.max(bodyStart, offset)))?.[1] ?? "";
      const scalaFramework =
        base.startsWith("munit.") || (base === "FunSuite" && /^import munit\./m.test(imports))
          ? "munit"
          : base.startsWith("org.scalatest.") || /^import org\.scalatest\./m.test(imports)
            ? "scalatest"
            : undefined;
      suite = { line: i, kind: "suite", name, path: [name], className: pkg + name, scalaFramework };
      const specs = body && scalaFramework === "scalatest" ? scalaSpecs(text, masked, body.start, body.end) : [];
      if (specs.length) out.push(suite);
      let at = start;
      let specLine = i;
      for (const { pos, path, tests } of specs) {
        for (; at < pos; at++) if (masked[at] === "\n") specLine++;
        // One icon a line, for the outermost: a scope written on one line runs its tests.
        if (out.at(-1)!.line === specLine) continue;
        out.push({
          ...suite,
          line: specLine,
          kind: tests ? "suite" : "test",
          name: `${name}.${path.join(" ")}`,
          path: [name, ...path],
          scalaTests: tests ?? [path.join(" ")],
        });
      }
      continue;
    }
    if (!suite || before !== bodyDepth) continue;
    if (/^@(?:org\.junit\.)?Test\b/.test(trimmed)) {
      pendingTest = true;
      if (!/\bdef\b/.test(trimmed)) continue;
    }
    const def = pendingTest && /\bdef\s+(\w+)\b/.exec(trimmed);
    if (!trimmed.startsWith("@") || def) pendingTest = false;
    const call = /^test\s*\(/.test(trimmed) && /^test\s*\(\s*("(?:[^"\\]|\\.)*")\s*\)/.exec(lines[i]!.trim());
    let name: string;
    try {
      if (def) name = def[1]!;
      else if (call) name = JSON.parse(call[1]!);
      else continue;
    } catch {
      continue;
    }
    if (out.at(-1)?.className !== suite.className) out.push(suite);
    out.push({
      ...suite,
      line: i,
      kind: "test",
      name: `${suite.name}.${name}`,
      path: [suite.name, name],
      junit: !!def,
    });
  }
  return out;
}

/** Zig: a top-level `pub fn main` and `test "name" {` / `test name {` blocks, nested ones too. */
export function zigTargets(content: string): RunTarget[] {
  if (content.length > MAX_SCAN) return [];
  const out: RunTarget[] = [];
  content.split("\n").forEach((line, i) => {
    if (/^pub\s+fn\s+main\s*\(/.test(line)) out.push({ line: i, kind: "main", name: "main", path: [] });
    const test = /^\s*test\s+(?:"((?:[^"\\]|\\.)*)"|([A-Za-z_]\w*))\s*\{/.exec(line);
    if (test) {
      // Unescape for display and for `--test-filter`: the runner reports the raw name.
      const name = test[1]?.replace(/\\(.)/g, "$1") ?? test[2]!;
      out.push({ line: i, kind: "test", name, path: [name] });
    }
  });
  return out;
}

/**
 * The package directory of a SwiftPM test file (`Tests/<target>/…`, SwiftPM's layout): `""` for the
 * project root, null for files outside a test target.
 */
export function swiftPackageDir(relPath: string): string | null {
  const m = /^(?:(.*)\/)?Tests\/[^/]+\/.+\.swift$/.exec(relPath);
  return m ? (m[1] ?? "") : null;
}

/**
 * Swift tests: `func test…()` methods of `XCTestCase` subclasses, Swift Testing `@Test` functions
 * (free or in a type), and the types holding them or marked `@Suite`. Paths are the enclosing types
 * and the function (`[TallySuite, addsPrices]`), as `swift test --filter` and the results name them.
 */
export function swiftTargets(content: string): RunTarget[] {
  if (content.length > MAX_SCAN || !/^\s*import\s+(XCTest|Testing)\b/m.test(content)) return [];
  const out: RunTarget[] = [];
  const types: { name: string; depth: number; line: number; xctest: boolean; suite: boolean; tests: number }[] = [];
  let depth = 0;
  let testAttr = false;
  let suiteAttr = false;
  // Braces outside literals and comments decide nesting.
  const lines = blankSwift(content).split("\n");
  lines.forEach((line, i) => {
    if (/@Test\b/.test(line)) testAttr = true;
    if (/@Suite\b/.test(line)) suiteAttr = true;
    const type =
      /\b(class|struct|actor|enum|extension)\s+(?!func\b|var\b|let\b|subscript\b)(\w+)(?:\s*:\s*([^{]*))?/.exec(line);
    const func = /\bfunc\s+(\w+)\s*\(/.exec(line);
    if (type) {
      const xctest = type[1] === "class" && /\bXCTestCase\b/.test(type[3] ?? "");
      types.push({ name: type[2]!, depth, line: i, xctest, suite: suiteAttr, tests: 0 });
      testAttr = suiteAttr = false;
    } else if (func) {
      const owner = types[types.length - 1];
      const direct = owner ? depth === owner.depth + 1 : depth === 0;
      const xctest =
        !!owner?.xctest && direct && /^test/.test(func[1]!) && /^\s*\)/.test(line.slice(func.index + func[0].length));
      if (direct && (testAttr || xctest)) {
        const path = [...types.map((t) => t.name), func[1]!];
        out.push({ line: i, kind: "test", name: path.join("."), path });
        types.forEach((t) => t.tests++);
      }
      testAttr = suiteAttr = false;
    }
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        const t = types[types.length - 1];
        if (t && depth === t.depth) {
          types.pop();
          if (t.tests || t.suite) {
            const path = [...types.map((o) => o.name), t.name];
            out.push({ line: t.line, kind: "suite", name: path.join("."), path });
          }
        }
      }
    }
  });
  return out.sort((a, b) => a.line - b.line);
}

/** Whether the project tests with Mocha or `node --test`, which look in `test/` by default, whatever a file's name. */
export function testsInTestDirectory(configs: readonly RunConfig[]): boolean {
  return configs.some((c) => c.isTest && ["mocha", "node-test"].includes(frameworkFor(c)));
}

/** Whether the project tests with Jasmine, which looks in `spec/` by default (`fooSpec.js` and the like). */
export function specsInSpecDirectory(configs: readonly RunConfig[]): boolean {
  return configs.some((c) => c.isTest && frameworkFor(c) === "jasmine");
}

/**
 * Run targets of a file (relative path picks the language). `testDirectory`: JS files in `test/`
 * hold tests whatever their name (`testsInTestDirectory`); `specDirectory`: the same for `spec/`
 * (`specsInSpecDirectory`).
 */
export function detectRunTargets(
  text: string,
  relPath: string,
  testDirectory = false,
  specDirectory = false,
  cargoRoots: readonly string[] = [],
  cargoEntryPoint?: boolean,
): RunTarget[] {
  if (text.length > MAX_SCAN) return [];
  const lines = text.split("\n");
  if (specDirectory && /(^|\/)spec\//.test(relPath) && targetLanguage(relPath) === "js") return jsTargets(text);
  switch (targetLanguage(relPath)) {
    case "csharp":
      return csharpTargets(text);
    case "rust":
      return rustTargets(lines, relPath, cargoRoots, cargoEntryPoint);
    case "js":
      return /\.(test|spec|cy)\.[cm]?[jt]sx?$|(^|\/)__tests__\//.test(relPath) ||
        (testDirectory && /(^|\/)test\//.test(relPath))
        ? jsTargets(text)
        : [];
    case "python": {
      // pythonTargets only reports a declaration header or a `__main__` guard, and doctests need a `>>>` line.
      const hasTargets = /^[^\S\n]*(?:(?:async\s+)?def\s|class\s)|__main__/m.test(text);
      const hasDoctests = text.includes(">>>");
      if (!hasTargets && !hasDoctests) return [];
      const strings = inTripleQuotes(lines);
      const targets = hasTargets ? pythonTargets(lines, strings) : [];
      // Docstring examples in any module; a line that is a test already keeps its test.
      const module = (relPath.split("/").pop() ?? relPath).replace(/\.py$/, "");
      const doctests = hasDoctests
        ? pythonDoctestTargets(lines, strings)
            .filter((d) => !targets.some((t) => t.line === d.line))
            .map((d) => (d.path.length ? d : { ...d, name: module }))
        : [];
      return [...targets, ...doctests].sort((a, b) => a.line - b.line);
    }
    case "php": {
      if (!/Test\.php$|(^|\/)tests?\//.test(relPath)) return [];
      const source = phpSource(text);
      return [...phpTargets(lines, source), ...pestTargets(source)].sort((a, b) => a.line - b.line);
    }
    case "go":
      return goTargets(text).filter((t) => t.kind === "main" || t.kind === "generate" || /_test\.go$/.test(relPath));
    case "jvm": {
      if (/\.(java|kts?)$/.test(relPath)) return javaKotlinTargets(text, relPath);
      if (/\.scala$/.test(relPath)) return scalaTargets(lines);
      const spock = spockTargets(text);
      const junit = jvmTargets(lines, relPath).filter((t) => !spock.some((s) => s.line === t.line));
      return [...spock, ...junit].sort((a, b) => a.line - b.line);
    }
    case "ruby":
      // RSpec files (`spec/`) are not Minitest.
      return /(^|\/)test_[^/]*\.rb$|_test\.rb$|(^|\/)tests?\//.test(relPath)
        ? rubyTargets(lines, !/_spec\.rb$/.test(relPath))
        : [];
    default:
      return [];
  }
}

/** Name pattern for a test's full name: the describe chain and the name, joined by `separator` (a pattern). */
export function jsNamePattern(target: RunTarget, separator = " "): string {
  const pattern = target.path
    // `test.each` placeholders (%s, $name, $user.name, ${…}) match anything.
    .map((name) => escapeRegExp(name).replace(/%[sdifjo#p]|\\\$\\\{[^}]*\\\}|\\\$\w+(?:\\\.\w+)*/g, ".*"))
    .join(separator)
    // A NUL can't be passed in an argument, nor a line break to npm's `.cmd` script on Windows.
    .replace(/\p{Cc}/gu, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
  return target.kind === "suite" ? `^${pattern}` : `^${pattern}$`;
}

function withLast(args: string[], f: (last: string) => string): string[] {
  return args.length ? [...args.slice(0, -1), f(args[args.length - 1]!)] : args;
}

/**
 * GoLand's "Run with Fuzzing" of a `Fuzz` function: its `go test` configuration with
 * `-fuzz` added. Null for other targets, and when the configuration doesn't test one
 * package (`go test -fuzz` refuses several).
 */
export function goFuzzConfig(config: RunConfig, target: RunTarget): RunConfig | null {
  if (target.kind !== "test" || target.path.length !== 1 || !/^Fuzz/.test(target.name)) return null;
  if (config.kind !== "go" || config.args[0] !== "test") return null;
  const parts = goTestParts(config.args);
  if (parts.targets.length !== 1 || /(^|\/)\.\.\.$/.test(parts.targets[0]!)) return null;
  const pattern = `^${escapeRegExp(target.name)}$`;
  const flags = withoutGoSelection(parts.flags);
  return {
    ...config,
    id: `${config.id}:fuzz`,
    name: `${config.name} (fuzzing)`,
    args: ["test", ...flags, ...parts.targets, "-run", pattern, "-fuzz", pattern, ...withoutGoSelection(parts.program)],
    ...(config.params?.goKind
      ? { params: { ...config.params, pattern, toolArgs: formatArgs([...flags, "-fuzz", pattern]) } }
      : {}),
  };
}

/** Run configuration for one target, or null when the project has no matching runner. */
export function targetConfig(
  target: RunTarget,
  relPath: string,
  configs: RunConfig[],
  content?: string,
  /** The test configuration to narrow (one of `testBasesFor`); the closest by default. */
  base?: RunConfig,
): RunConfig | null {
  if (target.kind === "main") {
    if (target.className)
      return applicationConfig({ className: target.className, spring: target.spring }, relPath, configs);
    return contextConfig(relPath, configs, content);
  }
  if (target.doctest) return doctestConfig(relPath, configs, target.path.join("."));
  const file = testConfigFor(relPath, configs, base, content);
  if (!file) {
    if (!target.className || !isPlainJava(relPath, configs)) return null;
    const method = target.kind === "test" ? target.path[target.path.length - 1] : undefined;
    return junitRunnerConfig(target.className, method, relPath, configs);
  }
  if (target.className && file.kind === "sbt") {
    // The file configuration ends in the file's suite glob: the class itself takes its place.
    // One test needs the framework's filter after sbt's `--`; without one the whole suite would
    // run, which a single test's run is not, so there is none.
    const extra: string[] = [];
    if (target.scalaTests) {
      // ScalaTest's `-t` takes one exact name; its substring filter (`-z`) could match other scopes.
      if (target.scalaTests.some((name) => /[\r\n;]/.test(name))) return null;
      extra.push("--", ...target.scalaTests.map((name) => `-t ${JSON.stringify(name)}`));
    } else if (target.kind === "test") {
      const name = target.path[target.path.length - 1]!;
      // `--tests=` takes a regular expression (junit-interface: `--tests=<REGEXPS>`), so the
      // name's metacharacters are escaped into a literal match.
      if (!name || /[\r\n;]/.test(name)) return null;
      // MUnit 1.0 truncates --tests names at '('. Its full-name glob keeps
      // punctuation literal except for '*', which needs the regex filter.
      if (target.scalaFramework === "munit" && !target.junit && !name.includes("*")) {
        extra.push("--", JSON.stringify(`${target.className}.${name}`));
      } else if (target.junit || target.scalaFramework === "munit") {
        if (/[,(]/.test(name)) return null;
        extra.push("--", JSON.stringify(`--tests=^${escapeRegExp(name)}$`));
      } else if (target.scalaFramework === "scalatest") extra.push("--", "-t", JSON.stringify(name));
      else return null;
    }
    const shortName =
      target.kind === "suite" && !target.scalaTests ? target.path[target.path.length - 1]! : target.name;
    return {
      ...file,
      // A scope's tests are part of what it runs: with others, it's another configuration.
      id: ["context:target", file.id, target.path.join("/"), ...(target.scalaTests ?? [])].join(":"),
      name: shortName,
      args: withLast(file.args, (task) => [task.split(" ")[0], target.className, ...extra].join(" ")),
      env: { ...file.env },
    };
  }
  if (target.className && (file.kind === "maven" || file.kind === "gradle")) {
    const method = target.kind === "test" ? target.path[target.path.length - 1] : undefined;
    // A Scala framework test name (`test("…")`) is not a JVM method: Gradle's `--tests` and
    // Surefire's `#method` select methods, so one such test (or scope) has no run of its own.
    if (target.scalaTests || (method && /\.scala$/.test(relPath) && !target.junit)) return null;
    // Spock compiles a feature to a method of another name: the builds select it by the feature's name,
    // OpenIDEA's JUnit runner can't.
    if (target.spock) {
      const config = jvmTestConfig(file, target.className, method && spockFilter(method, file.kind));
      return config && { ...config, name: target.name };
    }
    return runsJunitInIde(file, content)
      ? junitRunnerConfig(target.className, method, relPath, configs)
      : jvmTestConfig(file, target.className, method);
  }
  const shortName = target.kind === "suite" ? target.path[target.path.length - 1]! : target.name;
  const named = (args: string[]): RunConfig => ({
    ...file,
    id: `context:target:${file.id}:${relPath}:${target.path.join("/")}`,
    name: shortName,
    args,
    env: { ...file.env },
    detected: true,
  });
  // Cypress has no name filter of its own: `@cypress/grep` reads the full title (see `testing/cypress.ts`).
  if (frameworkFor(file) === "cypress") {
    const title = target.path.join(" ");
    // An environment variable can't hold a NUL.
    if (title.includes("\0")) return null;
    return { ...named([]), ...cypressSelection(file, cypressSpecs(file.args), { grep: [title] }) };
  }
  // Playwright selects by declaration line (`file:line`), which also covers a describe block.
  if (frameworkFor(file) === "playwright") return named(withLast(file.args, (f) => `${f}:${target.line + 1}`));
  // node:test selects by full name, through NODE_OPTIONS (see `nodeTest.ts`).
  if (frameworkFor(file) === "node-test")
    return { ...named(file.args), env: withNodeTestNamePattern(file.env, jsNamePattern(target)) };
  if (frameworkFor(file) === "mocha") return named([...file.args, "--grep", jsNamePattern(target)]);
  if (frameworkFor(file) === "jasmine") return named([...file.args, `--filter=${jsNamePattern(target)}`]);
  switch (file.kind) {
    case "dotnet-test": {
      const methods =
        target.kind === "suite" && content
          ? csharpTargets(content)
              .filter((t) => t.kind === "test" && t.path[0] === target.path[0])
              .map((t) => t.path.join("."))
          : [target.path.join(".")];
      return { ...named(file.args), params: { ...file.params, testMethods: JSON.stringify(methods) } };
    }
    case "unity-test":
      return { ...named(file.args), params: { ...file.params, filter: target.path.join(".") } };
    case "npm":
    case "bun":
    case "deno":
    case "node":
      // Vitest 5 joins the names by " > ", the other runners by a space.
      return named([...file.args, "-t", jsNamePattern(target, " (?:> )?")]);
    case "pytest":
    case "python": {
      const args = withLast(file.args, (f) => `${f}::${target.path.join("::")}`);
      if (file.kind !== "pytest" || file.params?.target === undefined) return named(args);
      return { ...named(args), params: { ...file.params, target: formatArgs([args.at(-1)!]) } };
    }
    case "phpunit": {
      const filter = !target.pest
        ? phpunitFilter([target.path], target.kind === "test" ? "test" : "suite")
        : target.kind === "suite"
          ? pestFilter(target.path)
          : pestFilter(target.path.slice(0, -1), target.path[target.path.length - 1]);
      return named(phpunitArgs(file.command, file.args, { target: relToCwd(relPath, file), filter }));
    }
    case "unittest": {
      if (!target.unittest) return null;
      // A command line the selection can't read ends with the module's dotted name: the class or test follows it.
      if (unittestAt(file.args) < 0) return named(withLast(file.args, (m) => `${m}.${target.path.join(".")}`));
      const label = [djangoLabel(relToCwd(relPath, file)), ...target.path].join(".");
      const tests = unittestSelection(file, { module: label });
      return { ...named(tests.args), ...(tests.params && { params: tests.params }) };
    }
    case "django-test": {
      // unittest's loader would call a module-level `test_*` function (or a plain class) to build the suite.
      if (!target.unittest) return null;
      const label = [djangoLabel(relToCwd(relPath, file)), ...target.path].join(".");
      const tests = djangoTestsOf(file, [label]);
      return tests ? { ...named(tests.args), ...(tests.params ? { params: tests.params } : {}) } : null;
    }
    case "go": {
      const pattern = `^${target.path.map(escapeRegExp).join("$/^")}$`;
      const benchmark = target.path[0]?.startsWith("Benchmark");
      const parts = goTestParts(file.args);
      const selection = benchmark ? ["-run", "^$", "-bench", pattern] : ["-run", pattern];
      const result = named([
        "test",
        ...withoutGoSelection(parts.flags),
        ...parts.targets,
        ...selection,
        ...withoutGoSelection(parts.program),
      ]);
      if (file.params?.goKind)
        result.params = {
          ...file.params,
          pattern: benchmark ? "^$" : pattern,
          toolArgs: formatArgs([...withoutGoSelection(parts.flags), ...(benchmark ? ["-bench", pattern] : [])]),
          programArgs: formatArgs(withoutGoSelection(parts.program).slice(1)),
        };
      return result;
    }
    case "rake":
    case "ruby": {
      // Minitest's `--name=`: `Class#test_x` names one test exactly, a regexp the rest. The `=` form is one
      // argument: rake's test loader would `require` the value of `-n x`.
      const full = target.path[0]!;
      const source = target.rubySpec ?? target.rubyTest;
      const pattern = source
        ? rubyRegexpFilter(source, file.kind === "rake")
        : target.kind === "test"
          ? `${full}#${target.path[1]}`
          : target.rubyModule
            ? `/^${full}::/`
            : `/^${full}#/`;
      return file.kind === "rake"
        ? named([...file.args, `TESTOPTS=--name=${pattern}`])
        : named([...file.args, `--name=${pattern}`]);
    }
    case "cargo": {
      const path = target.path.join("::");
      const filter = target.kind === "suite" ? [`${path}::`] : [path, "--exact"];
      if (!target.bench) return { ...named(cargoTargetArgs(file.args, filter)), params: {} };
      // A folder of that name inside `src` holds modules.
      const [, dir, binary] = /^(?!(?:.*\/)?src\/)(?:.*\/)?(benches|tests)\/([^/]+)\.rs$/.exec(relPath) ?? [];
      const only = binary ? [dir === "tests" ? "--test" : "--bench", binary] : [];
      const args = [...cargoBenchArgs(file.args), ...only, "--", ...filter];
      const config = named(args);
      return { ...config, id: `${config.id}:bench`, debugAdapter: null };
    }
    case "gradle":
      return named(
        withLast(file.args, (f) => (target.kind === "suite" ? f : `${f}.${target.path[target.path.length - 1]}`)),
      );
    case "maven":
      return named(
        withLast(file.args, (f) => (target.kind === "suite" ? f : `${f}#${target.path[target.path.length - 1]}`)),
      );
  }
  return null;
}
