/**
 * Create Test for a Python module (PyCharm's Create Test dialog): pytest stubs or a
 * `unittest.TestCase` class for the chosen functions and methods, added to the module's
 * test file without touching what is already there.
 */
import type { OutlineItem } from "@/platform/ipc";
import { ipcPath, isAbsolutePath } from "@/platform/paths";
import { basename, dirname } from "@/platform/project";
import { implicitPythonRunner, type PythonTestFramework } from "@/platform/pythonTestRunner";
import { declaredName } from "@/editor/core/copyReference";
import { newTestName, splitName } from "./testNaming";

export type { PythonTestFramework };

export interface PythonTestSubject {
  /** `name` for a function, `Class.name` for a method. */
  id: string;
  cls: string | null;
  name: string;
  /** Extent of the function, or of its class (0-based lines), for preselecting what is at the caret. */
  lines: { from: number; to: number; clsFrom?: number; clsTo?: number };
}

const CALLABLE = new Set(["function", "method", "constructor"]);
const testable = (name: string) => !name.startsWith("_") || name === "__init__";

/** The module's top-level functions and its top-level classes' methods, in source order. */
export function pythonTestSubjects(outline: readonly OutlineItem[]): PythonTestSubject[] {
  const out: PythonTestSubject[] = [];
  const push = (s: PythonTestSubject) => {
    // `@overload`s and conditional definitions repeat a name: one test each.
    if (!out.some((o) => o.id === s.id)) out.push(s);
  };
  for (const item of outline) {
    const name = declaredName(item);
    if (CALLABLE.has(item.kind) && testable(name)) {
      push({ id: name, cls: null, name, lines: { from: item.range.start.line, to: item.range.end.line } });
    } else if (item.kind === "class" && !name.startsWith("_")) {
      for (const m of item.children) {
        const method = declaredName(m);
        if (!CALLABLE.has(m.kind) || !testable(method)) continue;
        push({
          id: `${name}.${method}`,
          cls: name,
          name: method,
          lines: {
            from: m.range.start.line,
            to: m.range.end.line,
            clsFrom: item.range.start.line,
            clsTo: item.range.end.line,
          },
        });
      }
    }
  }
  return out;
}

/** Subjects at `line`: the function or method there, else every method of the class there. */
export function subjectsAtLine(subjects: readonly PythonTestSubject[], line: number): PythonTestSubject[] {
  const own = subjects.filter((s) => s.lines.from <= line && line <= s.lines.to);
  if (own.length) return own;
  return subjects.filter((s) => s.lines.clsFrom !== undefined && s.lines.clsFrom <= line && line <= s.lines.clsTo!);
}

/** What the Create Test dialog collects besides the chosen members. */
export interface PythonTestSettings {
  directory: string;
  fileName: string;
  className: string;
  framework: PythonTestFramework;
}

/** `TestTaskList` for `task_list.py`, `TestModels` for `models.py`: the default unittest class. */
export function pythonTestClassName(subjectPath: string): string {
  const { stem } = splitName(newTestName(basename(subjectPath)));
  const words = stem
    .replace(/^test_?/, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const camel = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
  if (!camel) return "TestModule";
  return /^Test[A-Z0-9_]/.test(camel) ? camel : `Test${camel}`;
}

/**
 * Defaults for the dialog: the existing test file Go to Test found, else the path its
 * `testDirectoryFor` / `newTestName` lookup chose. The framework follows the project's Python
 * test runner setting; with Autodetect, an existing test file's text decides unittest or pytest.
 */
export function pythonTestDefaults(
  subjectPath: string,
  existing: string | null,
  path: string,
  existingText?: string | null,
): PythonTestSettings {
  const target = existing ?? path;
  const dir = dirname(target);
  return {
    // Drive-root directories need a trailing slash; native `C:\` is stored as `C:/`.
    directory: ipcPath(/^[A-Za-z]:$/.test(dir) ? `${dir}/` : dir),
    fileName: basename(target),
    className: pythonTestClassName(subjectPath),
    framework: implicitPythonRunner(existing ? (existingText ?? "") : ""),
  };
}

/** Absolute path of a test file from the dialog's (validated absolute) directory and bare file name. */
export function pythonTestFilePath(directory: string, fileName: string): string {
  const dir = ipcPath(directory.trim()).replace(/[\\/]+$/, "");
  return `${dir}/${fileName.trim()}`;
}

const testName = (s: PythonTestSubject) => `test_${s.name === "__init__" ? "init" : s.name}`;

interface Change {
  from: number;
  to?: number;
  insert: string;
}

export interface TestFileEdit {
  changes: Change[];
  /** Caret in the edited text: the body of the first new test. */
  caret: number;
}

const indentOf = (line: string) => line.length - line.trimStart().length;

const TOKEN = /("""|''')(?:\\[\s\S]|[^\\])*?\1|(["'])(?:[^\\"'\n]+|\\[\s\S]|(?!\2)["'])*\2?|#.*|\\\n|[([{]|[)\]}]|\n/g;
/** Starts a statement: a bracket still open above it is never closed. */
const NEW_STATEMENT = /^\s*(?:(?:async\s+)?def|class)\s|^(?:import|from)\s|^@/;

interface CodeLine {
  /** The line without its comment, every character of a string (quotes too) replaced by `"`. */
  code: string;
  /** Whether it goes on with a string, a bracket or a `\` from the line above. */
  continued: boolean;
}

function codeLines(text: string): CodeLine[] {
  const lines = text.split("\n");
  const continued = new Set<number>();
  /** The lines below the open bracket. They continue it only once it closes. */
  let inBracket: number[] = [];
  let code = "";
  let line = 0;
  let depth = 0;
  let pos = 0;
  for (const m of text.matchAll(TOKEN)) {
    const token = m[0];
    code += text.slice(pos, m.index);
    pos = m.index + token.length;
    if (token === "\n") {
      line++;
      if (NEW_STATEMENT.test(lines[line]!)) {
        depth = 0;
        inBracket = [];
      }
      if (depth) inBracket.push(line);
      code += token;
    } else if (token === "\\\n") {
      continued.add(++line);
      code += " \n";
    } else if (m[1] || m[2]) {
      for (let n = token.split("\n").length; n > 1; n--) continued.add(++line);
      code += token.replace(/[^\n]/g, '"');
    } else if (!token.startsWith("#")) {
      depth = Math.max(0, depth + ("([{".includes(token) ? 1 : -1));
      if (!depth) {
        for (const n of inBracket) continued.add(n);
        inBracket = [];
      }
      code += token;
    }
  }
  code += text.slice(pos);
  return code.split("\n").map((c, i) => ({ code: c, continued: continued.has(i) }));
}

/** The last line of the statement that starts at `line`. */
function statementEnd(lines: readonly CodeLine[], line: number): number {
  let end = line;
  while (lines[end + 1]?.continued) end++;
  return end;
}

/** Line start offsets of `text`, plus its length. */
function lineStarts(lines: readonly string[]): number[] {
  const starts = [0];
  for (const l of lines) starts.push(starts[starts.length - 1]! + l.length + 1);
  return starts;
}

const IDENT = /^[A-Za-z_]\w*$/;

const PYTHON_KEYWORDS = new Set(
  (
    "False None True and as assert async await break class continue def del elif else except finally " +
    "for from global if import in is lambda nonlocal not or pass raise return try while with yield"
  ).split(" "),
);

/** Why the dialog can't create the test yet, or null. */
export function pythonTestProblem(
  { directory, fileName, className, framework }: PythonTestSettings,
  memberCount: number,
): string | null {
  if (!directory.trim()) return "Enter a target directory";
  if (!isAbsolutePath(ipcPath(directory.trim()))) return "Enter an absolute target directory";
  const file = fileName.trim();
  if (!file) return "Enter a test file name";
  if (/[\\/]/.test(file)) return "The test file name must not contain a path";
  if (!file.endsWith(".py")) return "The test file name must end with .py";
  if (!memberCount) return "Select the methods to test";
  if (framework === "unittest") {
    const name = className.trim();
    if (!name) return "Enter a test class name";
    if (!IDENT.test(name) || PYTHON_KEYWORDS.has(name)) return "Test class name is not a valid identifier";
  }
  return null;
}

/**
 * The dotted module a test imports `path` from: relative to the innermost source root that
 * holds it (else the project, a leading `src/` dropped), `__init__` folded. Null when a part
 * is no identifier (`my-tool.py`), which no import can name.
 */
export function pythonImportPath(path: string, root: string | null, sourceRoots: readonly string[]): string | null {
  const base = [...sourceRoots].filter((r) => path.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
  let parts: string[];
  if (base)
    parts = path
      .slice(base.length + 1)
      .replace(/\.pyi?$/, "")
      .split("/");
  else {
    const rel = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
    parts = rel.replace(/\.pyi?$/, "").split("/");
    const src = parts.lastIndexOf("src");
    if (src >= 0 && src < parts.length - 1) parts.splice(0, src + 1);
  }
  if (parts.length > 1 && parts[parts.length - 1] === "__init__") parts.pop();
  return parts.length && parts.every((p) => IDENT.test(p)) ? parts.join(".") : null;
}

interface ImportStatement {
  /** First and last line (a parenthesised or `\\`-continued import spans several). */
  from: number;
  to: number;
  module: string | null;
  names: string[];
  /** Each `from m import a as b` item: the original name and the local name. */
  fromItems: Array<{ name: string; local: string }>;
  /** Modules of a plain `import a, b` statement, leaving out any imported with `as`. */
  modules: string[];
  /** `from m import a, b` alone on one line, which can be extended in place. */
  simple: boolean;
}

/** The file's top-level `import` / `from … import …` statements. */
function importStatements(lines: readonly CodeLine[]): ImportStatement[] {
  const out: ImportStatement[] = [];
  lines.forEach(({ code, continued }, from) => {
    if (continued || !/^(import|from)\s/.test(code)) return;
    let to = statementEnd(lines, from);
    // `from m import (` that isn't closed yet: the names below it are still its own.
    if (/\([^)]*$/.test(lines[to]!.code))
      while (lines[to + 1]?.code.trim() && !NEW_STATEMENT.test(lines[to + 1]!.code)) to++;
    const body = lines
      .slice(from, to + 1)
      .map((l) => l.code)
      .join(" ");
    const parts = body.split(";");
    const fromImports = parts.map((part) => /^\s*from\s+(\S+)\s+import\b(.*)$/.exec(part));
    const fromItems = fromImports.flatMap((m) =>
      (m?.[2] ?? "")
        .replace(/[()]/g, " ")
        .split(",")
        .map((n) => n.trim().split(/\s+as\s+/))
        .filter((item) => (item[0] ?? "").trim() !== "")
        .map(([name, alias]) => ({ name: name!.trim(), local: (alias ?? name!).trim() })),
    );
    const names = fromItems.map((item) => item.local);
    const modules = parts.flatMap((part) => {
      const m = /^\s*import\s+(.*)$/.exec(part);
      return m
        ? m[1]!
            .replace(/[()]/g, " ")
            .split(",")
            .map((n) => n.trim())
            .filter((n) => n && !/\s+as\s+/.test(n))
        : [];
    });
    out.push({
      from,
      to,
      module: fromImports[0]?.[1] ?? null,
      names,
      fromItems,
      modules,
      simple: to === from && !!fromImports[0] && !/[(*;]/.test(body),
    });
  });
  return out;
}

/** The line after the file's leading comments (shebang, coding line) and module docstring. */
function headerEnd(lines: readonly CodeLine[]): number {
  const first = lines.findIndex((l) => l.code.trim());
  if (first < 0) return lines.length;
  const end = statementEnd(lines, first) + 1;
  const statement = lines
    .slice(first, end)
    .map((l) => l.code)
    .join("")
    .split(";")[0]!;
  return /^[rRuUbB]{0,2}"[rRuUbB"]*$/.test(statement.replace(/[()\s]/g, "")) ? end : first;
}

type StubTarget = { framework: "pytest" } | { framework: "unittest"; className: string };

/**
 * The edit that adds pytest stubs for `chosen` to the test file `text` (empty for a new
 * file): `from module import …` gains the names it lacks, methods of an existing `Test<Class>`
 * go to the end of that class, the rest to the end of the file. Null when every test exists.
 */
export function pytestStubEdit(
  text: string,
  module: string | null,
  chosen: readonly PythonTestSubject[],
  unit = "    ",
): TestFileEdit | null {
  return stubEdit(text, module, chosen, { framework: "pytest" }, unit);
}

/**
 * The edit that adds unittest stubs for `chosen` to `text`: one `unittest.TestCase` class
 * named `className`, its methods appended to the class when it exists already, plus the
 * imports both need. Null when every test exists, or when a class named `className` exists
 * but is not a `unittest.TestCase`.
 */
export function unittestStubEdit(
  text: string,
  module: string | null,
  chosen: readonly PythonTestSubject[],
  className: string,
  unit = "    ",
): TestFileEdit | null {
  return stubEdit(text, module, chosen, { framework: "unittest", className }, unit);
}

interface TestClass {
  /** Last non-blank line of the class (0-based). */
  end: number;
  tests: Set<string>;
  indent: string | null;
  /** Whether the class inherits `unittest.TestCase` (directly, via an alias, or from a class in this file). */
  unittest: boolean;
}

interface ClassHeader {
  name: string;
  /** Parenthesized base classes, across lines. */
  bases: string[];
  /** Last line of the header (its `:`). */
  end: number;
}

/** A top-level `class Name(bases):` header at `start`, with its complete base list. */
function classHeader(lines: readonly CodeLine[], start: number): ClassHeader | null {
  const m = /^class\s+(\w+)/.exec(lines[start]?.code ?? "");
  if (!m) return null;
  let base = "";
  let depth = 0;
  let end = start;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!.code;
    let closed = false;
    for (let j = i === start ? m[0].length : 0; j < line.length; j++) {
      const ch = line[j]!;
      if (ch === "(") {
        if (depth > 0) base += ch;
        depth++;
      } else if (ch === ")") {
        depth = Math.max(0, depth - 1);
        if (depth > 0) base += ch;
      } else if (ch === ":" && depth === 0) {
        closed = true;
        break;
      } else if (depth > 0) {
        base += ch;
      }
    }
    end = i;
    if (closed || (i > start && !lines[i]!.continued && depth === 0)) break;
    base += " ";
  }
  const bases = base
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);
  return { name: m[1]!, bases, end };
}

const baseName = (base: string) => base.trim().replace(/\[.*$/, "").trim();

/** Top-level tests and `class …:` blocks already in the file. */
function scanTestFile(code: readonly CodeLine[]): { topTests: Set<string>; classes: Map<string, TestClass> } {
  const topTests = new Set<string>();
  const classes = new Map<string, TestClass>();
  const bases = new Map<string, string[]>();
  let current: TestClass | null = null;
  for (let i = 0; i < code.length; i++) {
    const line = code[i]!.code;
    if (!line.trim()) continue;
    if (code[i]!.continued) {
      if (current) current.end = i;
      continue;
    }
    const indent = indentOf(line);
    if (indent === 0) {
      current = null;
      const header = classHeader(code, i);
      if (header) {
        current = { end: header.end, tests: new Set(), indent: null, unittest: false };
        classes.set(header.name, current);
        bases.set(header.name, header.bases);
        i = header.end;
        continue;
      }
      const def = /^(?:async\s+)?def\s+(\w+)/.exec(line);
      if (def) topTests.add(def[1]!);
      continue;
    }
    if (current) {
      current.end = i;
      current.indent ??= line.slice(0, indent);
      const def = /^\s+(?:async\s+)?def\s+(\w+)/.exec(line);
      if (def) current.tests.add(def[1]!);
    }
  }

  // Resolve TestCase bases: `unittest.TestCase` / `TestCase`, imported aliases such as
  // `from unittest import TestCase as TC`, and classes of this file that inherit one.
  const testCaseNames = new Set<string>();
  for (const st of importStatements(code)) {
    if (st.module !== "unittest" && !st.module?.startsWith("unittest.")) continue;
    for (const item of st.fromItems) if (item.name === "TestCase") testCaseNames.add(item.local);
  }
  const direct = (base: string): boolean => {
    const name = baseName(base);
    if (!name || name.includes("=")) return false;
    return testCaseNames.has(name) || name === "TestCase" || name.endsWith(".TestCase");
  };
  const resolved = new Map<string, boolean>();
  const isUnittest = (name: string, seen: Set<string>): boolean => {
    const known = resolved.get(name);
    if (known !== undefined) return known;
    if (!classes.has(name) || seen.has(name)) return false;
    const next = new Set(seen).add(name);
    const result = (bases.get(name) ?? []).some((base) => {
      const parent = baseName(base);
      if (direct(parent)) return true;
      return !parent.includes(".") && !parent.includes("=") && isUnittest(parent, next);
    });
    resolved.set(name, result);
    return result;
  };
  for (const [name, cls] of classes) cls.unittest = isUnittest(name, new Set());
  return { topTests, classes };
}

/** Whether `text` already has a top-level class named `className` that is not a `unittest.TestCase`. */
export function pythonTestClassConflict(text: string, className: string): boolean {
  const cls = scanTestFile(codeLines(text)).classes.get(className);
  return cls !== undefined && !cls.unittest;
}

function stubEdit(
  text: string,
  module: string | null,
  chosen: readonly PythonTestSubject[],
  target: StubTarget,
  unit: string,
): TestFileEdit | null {
  const lines = text.split("\n");
  const code = codeLines(text);
  const starts = lineStarts(lines);
  const at = (line: number) => Math.min(starts[line]!, text.length);
  const { topTests, classes } = scanTestFile(code);
  const existingClass = target.framework === "unittest" ? classes.get(target.className) : undefined;
  // Appending unittest methods to a class that is not a TestCase would never run under unittest,
  // and adding a second class of the same name would shadow the existing one.
  if (existingClass && !existingClass.unittest) return null;

  const methodNames = new Map<PythonTestSubject, string>();
  let missing: PythonTestSubject[];
  if (target.framework === "unittest") {
    const existingTests = existingClass?.tests ?? new Set<string>();
    const taken = new Set(existingTests);
    // A bare test name shared by several chosen subjects is ambiguous: a plain test_<name>
    // in the class cannot tell which subject it covers, so those subjects get scoped names.
    const plainCounts = new Map<string, number>();
    for (const s of chosen) {
      const plain = testName(s);
      plainCounts.set(plain, (plainCounts.get(plain) ?? 0) + 1);
    }
    missing = [];
    for (const s of chosen) {
      const plain = testName(s);
      const scoped = s.cls ? `test_${s.cls}_${s.name === "__init__" ? "init" : s.name}` : plain;
      const shared = (plainCounts.get(plain) ?? 0) > 1;
      // A scoped test from an earlier run covers the subject; a plain test does too unless
      // several chosen subjects share that bare name (a top-level function keeps its plain name).
      if (existingTests.has(scoped)) continue;
      if (!shared && existingTests.has(plain)) continue;
      // Methods in one unittest class share one namespace: name clashes get the class in the name.
      let name = shared && s.cls !== null ? scoped : plain;
      if (taken.has(name)) {
        name = scoped;
        for (let n = 2; taken.has(name); n++) name = `${scoped}_${n}`;
      }
      taken.add(name);
      methodNames.set(s, name);
      missing.push(s);
    }
  } else {
    missing = chosen.filter((s) =>
      s.cls === null ? !topTests.has(testName(s)) : !classes.get(`Test${s.cls}`)?.tests.has(testName(s)),
    );
    for (const s of missing) methodNames.set(s, testName(s));
  }
  if (!missing.length) return null;
  const methodName = (s: PythonTestSubject) => methodNames.get(s) ?? testName(s);

  const changes: Change[] = [];
  // Where each new stub's body starts, relative to the start of its change's text.
  const bodies: Array<{ change: Change; rel: number }> = [];

  // Imports: names the file already imports, from this module or another (`from pkg import X`), stay as they are.
  const statements = importStatements(code);
  const imported = new Set(statements.flatMap((st) => st.names));
  const names = module ? [...new Set(missing.map((s) => s.cls ?? s.name))].filter((n) => !imported.has(n)) : [];
  const own = statements.find((st) => st.simple && st.module === module);
  /** Inserts whole lines before line `line`, keeping a file without a final newline intact. */
  const insertLines = (line: number, insert: string): Change => {
    const from = at(line);
    return { from, insert: from === text.length && !text.endsWith("\n") ? `\n${insert.replace(/\n$/, "")}` : insert };
  };
  if (names.length && own) {
    changes.push({ from: at(own.from) + code[own.from]!.code.trimEnd().length, insert: `, ${names.join(", ")}` });
  }
  const needsUnittest =
    target.framework === "unittest" &&
    !statements.some((st) => st.modules.some((n) => n === "unittest" || n.startsWith("unittest.")));
  // A new file takes its imports in the same change as the stubs below.
  let emptyImports = "";
  if (!statements.length) {
    const linesToAdd: string[] = [];
    if (needsUnittest) linesToAdd.push("import unittest\n");
    if (names.length && !own) linesToAdd.push(`from ${module} import ${names.join(", ")}\n`);
    const line = linesToAdd.join("");
    if (line) {
      if (!text.trim()) emptyImports = line;
      else {
        // After a shebang, coding line or module docstring; two blank lines before the code below.
        const h = headerEnd(code);
        const next = lines[h];
        const after = next !== undefined && next.trim() ? "\n\n" : "";
        const header = lines.slice(0, h).some((l) => l.trim());
        changes.push(header ? insertLines(h, `\n${line}${after}`) : { from: 0, insert: `${line}\n\n` });
      }
    }
  } else {
    const future = statements.filter((st) => st.module === "__future__");
    const lastFuture = future[future.length - 1];
    const firstOther = statements.find((st) => st.module !== "__future__");
    const standalone = new Map<number, string>();
    const addAt = (line: number, insert: string) => standalone.set(line, (standalone.get(line) ?? "") + insert);
    if (needsUnittest) {
      if (lastFuture) addAt(lastFuture.to + 1, "import unittest\n");
      else if (firstOther) addAt(firstOther.from, "import unittest\n");
    }
    if (names.length && !own)
      addAt(statements[statements.length - 1]!.to + 1, `from ${module} import ${names.join(", ")}\n`);
    for (const [line, insert] of standalone) changes.push(insertLines(line, insert));
  }

  const selfParam = (s: PythonTestSubject) => (target.framework === "unittest" || s.cls ? "self" : "");
  const stub = (s: PythonTestSubject, indent: string, inner = unit) =>
    `${indent}def ${methodName(s)}(${selfParam(s)}):\n${indent}${inner}assert False\n`;
  /** Appends `piece` to `out`, noting where its body starts. */
  const add = (out: { text: string; bodies: number[] }, sep: string, piece: string) => {
    out.text += sep;
    out.bodies.push(out.text.length + piece.indexOf("assert"));
    out.text += piece;
  };

  // Methods of classes that already have a test class: at the end of that class.
  const newTop: PythonTestSubject[] = [];
  const newClasses = new Map<string, PythonTestSubject[]>();
  const intoClasses = new Map<string, PythonTestSubject[]>();
  if (target.framework === "unittest") {
    const map = existingClass?.unittest ? intoClasses : newClasses;
    map.set(target.className, missing);
  } else {
    for (const s of missing) {
      if (s.cls === null) {
        newTop.push(s);
        continue;
      }
      const cls = `Test${s.cls}`;
      const map = classes.has(cls) ? intoClasses : newClasses;
      map.set(cls, [...(map.get(cls) ?? []), s]);
    }
  }
  for (const [name, list] of intoClasses) {
    const out = { text: "", bodies: [] as number[] };
    // The class's own indentation (tabs, two spaces), whatever the editor's unit.
    const existing = classes.get(name)!;
    const indent = existing.indent ?? unit;
    for (const s of list) add(out, "\n", stub(s, indent, indent));
    const from = at(existing.end + 1);
    // A class on the file's last line without a newline after it.
    const lead = from === text.length && !text.endsWith("\n") ? "\n" : "";
    const change = { from, insert: lead + out.text };
    changes.push(change);
    for (const rel of out.bodies) bodies.push({ change, rel: rel + lead.length });
  }

  // New top-level tests, then new test classes, at the end of the file.
  const tail = { text: "", bodies: [] as number[] };
  for (const s of newTop) add(tail, "\n\n", stub(s, ""));
  for (const [name, list] of newClasses) {
    tail.text += target.framework === "unittest" ? `\n\nclass ${name}(unittest.TestCase):\n` : `\n\nclass ${name}:\n`;
    list.forEach((s, i) => add(tail, i ? "\n" : "", stub(s, unit)));
  }
  if (tail.text) {
    let change: Change;
    if (!text.trim()) {
      // A new file: the stubs follow the import line, which becomes part of this change.
      const head = emptyImports;
      const body = head ? tail.text : tail.text.replace(/^\n+/, "");
      const shift = head.length - (tail.text.length - body.length);
      change = { from: 0, to: text.length, insert: head + body };
      for (const rel of tail.bodies) bodies.push({ change, rel: rel + shift });
    } else {
      // A class insertion at the very end already ends the line.
      const lead =
        text.endsWith("\n") || changes.some((c) => c.from === text.length && c.insert.endsWith("\n")) ? "" : "\n";
      change = { from: text.length, insert: lead + tail.text };
      for (const rel of tail.bodies) bodies.push({ change, rel: rel + lead.length });
    }
    changes.push(change);
  }

  // Caret: the first new body in the document, in edited-text coordinates.
  const sorted = [...changes].sort((a, b) => a.from - b.from);
  const finalOffset = (change: Change, rel: number) => {
    let shift = 0;
    for (const c of sorted) {
      if (c === change) break;
      shift += c.insert.length - ((c.to ?? c.from) - c.from);
    }
    return change.from + shift + rel;
  };
  const caret = Math.min(...bodies.map((b) => finalOffset(b.change, b.rel)));
  return { changes: sorted, caret };
}
