/**
 * Navigate › Test / Test Subject (⇧⌘T): from a class to its tests and back,
 * by the naming conventions of `testNaming.ts` and the project's source /
 * test roots. In Python, a function or method at the caret goes to the
 * matching test method (and back), falling back to the file. One match opens
 * it; several show a chooser; with none (or always, in the chooser) "Create
 * New Test…" creates one from the file templates.
 */
import { basename, dirname } from "@/platform/project";
import { tx } from "@/platform/i18n";
import { isTestFile, rootOfPath } from "@/platform/projectRoots";
import type { RootFolder } from "@/platform/languageSettings";
import type { OutlineItem, Pos, Range } from "@/platform/ipc";
import { declaredName } from "@/editor/core/copyReference";
import {
  fallbackSubjectNamesFor,
  fallbackTestNamesFor,
  isTestName,
  newTestName,
  rankCandidates,
  rustTestModuleOffset,
  splitName,
  subjectClassNamesFor,
  subjectMethodNamesFor,
  subjectNamesFor,
  testClassNamesFor,
  testMethodNamesFor,
  testNamesFor,
} from "./testNaming";

export type ChooserItem = {
  label: string;
  run: () => void | Promise<void>;
} & ({ kind: "target"; detail: string } | { kind: "create" });

/** The Python function or method around the caret, from the document outline. */
export interface CaretMethod {
  /** Bare name (`add`, `test_add`), without a parameter list. */
  name: string;
  /** Class declaring it, when it is a method. */
  className: string | null;
  /** Whole extent of the declaration. */
  range: Range;
}

export interface TestNavDeps {
  projectRoot: () => string | null;
  roots: () => RootFolder[];
  /** Absolute paths of project files named exactly `name`. */
  findByName: (name: string) => Promise<string[]>;
  /** Open `path`, at a character offset of the current file or at a `Pos` in `path`. */
  open: (path: string, target?: number | Pos) => Promise<void>;
  choose: (title: string, items: ChooserItem[]) => void;
  hint: (text: string) => void;
  /** Create New Test… in `directory` (file templates), or a Rust test module in the file itself. */
  createTest: (req: { directory: string; name: string; extension: string; subject: string }) => void;
  createRustTestModule: () => void;
  /** Create Test for a Python module: pytest stubs added to `existing` (its test file), else to a new file at `path`. */
  createPythonTest?: (req: { existing: string | null; path: string }) => void;
  /** Name of the top-level class, interface, enum or object around the caret, if any. */
  classAtCaret?: () => Promise<string | null>;
  /** Function or method around the caret in a Python file, if any. */
  methodAtCaret?: () => Promise<CaretMethod | null>;
  /** Document outline of the project file at `path`. */
  outline?: (path: string) => Promise<OutlineItem[]>;
}

/** Languages whose files are named after a class but may declare several top-level ones. */
const CLASS_FILE = /\.(java|kt|scala|groovy|cs)$/;

/** The file name as the class at the caret would have it (`Helper.java` inside `Widget.java`), else the file's own. */
async function subjectFileName(path: string, deps: TestNavDeps): Promise<string> {
  const name = basename(path);
  if (!CLASS_FILE.test(name) || !deps.classAtCaret) return name;
  const cls = await deps.classAtCaret().catch(() => null);
  return cls ? cls + splitName(name).ext : name;
}

const isRustIntegrationTest = (path: string) => path.endsWith(".rs") && /\/tests\/[^/]+\.rs$/.test(path);

export function isTestSide(path: string, roots: readonly RootFolder[]): boolean {
  return isTestFile(path, [...roots]) || isTestName(basename(path)) || isRustIntegrationTest(path);
}

const CALLABLE: ReadonlySet<string> = new Set(["function", "method", "constructor"]);

interface OutlineMethod {
  name: string;
  className: string | null;
  item: OutlineItem;
}

/** Top-level functions and top-level class methods of a Python outline. */
function outlineMethods(outline: readonly OutlineItem[]): OutlineMethod[] {
  const out: OutlineMethod[] = [];
  for (const item of outline) {
    if (CALLABLE.has(item.kind)) out.push({ name: declaredName(item), className: null, item });
    else if (item.kind === "class")
      for (const child of item.children)
        if (CALLABLE.has(child.kind))
          out.push({ name: declaredName(child), className: declaredName(item), item: child });
  }
  return out;
}

/** Position of the method named one of `names` (tried in order) in `outline`, preferring `classes`. */
export function methodPositionInOutline(
  outline: readonly OutlineItem[],
  names: readonly string[],
  classes: readonly string[] = [],
): Pos | null {
  const methods = outlineMethods(outline);
  for (const name of names) {
    const named = methods.filter((m) => m.name === name);
    if (!named.length) continue;
    const inClass = classes.map((cls) => named.find((m) => m.className === cls)).find((m) => m !== undefined);
    const match = inClass ?? named.find((m) => m.className === null) ?? named[0];
    if (match) return match.item.selection_range.start;
  }
  return null;
}

const before = (a: Pos, b: Pos) => a.line < b.line || (a.line === b.line && a.col <= b.col);
const contains = (range: Range, pos: Pos) => before(range.start, pos) && before(pos, range.end);

/** The top-level function or class method around `caret` in a Python outline (nested defs belong to their method). */
export function methodAtCaretInOutline(
  outline: readonly OutlineItem[],
  caret: Pos,
): { name: string; className: string | null; range: Range } | null {
  const hit = outlineMethods(outline).find((m) => contains(m.item.range, caret));
  return hit ? { name: hit.name, className: hit.className, range: hit.item.range } : null;
}

const PYTHON = /\.py$/;

async function caretMethodOf(path: string, deps: TestNavDeps): Promise<CaretMethod | null> {
  if (!PYTHON.test(path) || !deps.methodAtCaret) return null;
  return (await deps.methodAtCaret().catch(() => null)) ?? null;
}

/** Opens `path` at the method named one of `names` (in `classes`) when its outline has one, else the file. */
async function openMethod(
  path: string,
  names: readonly string[],
  classes: readonly string[],
  deps: TestNavDeps,
): Promise<void> {
  if (names.length && deps.outline) {
    const outline = await deps.outline(path).catch(() => [] as OutlineItem[]);
    const pos = methodPositionInOutline(outline, names, classes);
    if (pos) return deps.open(path, pos);
  }
  return deps.open(path);
}

/** Path below the innermost root (`com/x/Foo.java` for `src/main/java/com/x/Foo.java`). */
function belowRoot(root: string | null, roots: readonly RootFolder[]) {
  return (path: string): string | null => {
    if (!root || !path.startsWith(root + "/")) return null;
    const rel = path.slice(root.length + 1);
    const r = rootOfPath(path, [...roots]);
    return r && r.path ? rel.slice(r.path.length + 1) : rel;
  };
}

const commonSegments = (a: string, b: string) => {
  const x = a.split("/");
  const y = b.split("/");
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
};

/** Where Create New Test… puts the test: the mirrored package under the closest test root, else next to the file. */
export function testDirectoryFor(path: string, projectRoot: string | null, roots: readonly RootFolder[]): string {
  const dir = dirname(path);
  if (!projectRoot) return dir;
  const own = rootOfPath(path, [...roots]);
  const tests = roots.filter((r) => r.kind === "test");
  if (!own || own.kind !== "source" || !tests.length) return dir;
  const best = [...tests].sort((a, b) => commonSegments(own.path, b.path) - commonSegments(own.path, a.path))[0]!;
  const ownBase = own.path ? `${projectRoot}/${own.path}` : projectRoot;
  const relDir = dir === ownBase ? "" : dir.slice(ownBase.length + 1);
  const base = best.path ? `${projectRoot}/${best.path}` : projectRoot;
  return relDir ? `${base}/${relDir}` : base;
}

/**
 * Files `accept`ed under the names of the first group with one in the folder of `from` or its
 * mirrored package, else of the first group that has any.
 */
async function findInGroups(
  from: string,
  groups: readonly (readonly string[])[],
  accept: (path: string) => boolean,
  relBelowRoot: (path: string) => string | null,
  deps: TestNavDeps,
): Promise<string[]> {
  const found = await Promise.all(
    groups.map(async (names) => {
      const paths = await Promise.all(names.map((n) => deps.findByName(n).catch(() => [] as string[])));
      return [...new Set(paths.flat())].filter((p) => p !== from && accept(p));
    }),
  );
  const packageOf = (path: string) => {
    const rel = relBelowRoot(path);
    return rel === null ? null : dirname(`/${rel}`);
  };
  const own = packageOf(from);
  const isNear = (p: string) => dirname(p) === dirname(from) || (own !== null && packageOf(p) === own);
  return found.find((paths) => paths.some(isNear)) ?? found.find((paths) => paths.length) ?? [];
}

function relLabel(root: string | null, path: string) {
  return root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
}

export async function gotoTestOrSubject(path: string, text: string, deps: TestNavDeps): Promise<void> {
  const roots = deps.roots();
  const root = deps.projectRoot();
  const name = await subjectFileName(path, deps);
  const { stem } = splitName(name);
  const below = belowRoot(root, roots);
  const method = await caretMethodOf(path, deps);

  if (isTestSide(path, roots)) {
    const groups = [subjectNamesFor(name), ...fallbackSubjectNamesFor(name)];
    const found = await findInGroups(path, groups, (p) => !isTestSide(p, roots), below, deps);
    const subjects = rankCandidates(path, found, below);
    const names = method ? subjectMethodNamesFor(method.name) : [];
    const classes = method?.className ? subjectClassNamesFor(method.className) : [];
    if (subjects.length === 1) return openMethod(subjects[0]!, names, classes, deps);
    if (!subjects.length) return deps.hint("No test subject found");
    return deps.choose(
      tx`Choose Test Subject for ${stem} (${subjects.length} found)`,
      subjects.map((p) => ({
        kind: "target",
        label: basename(p),
        detail: relLabel(root, dirname(p)),
        run: () => openMethod(p, names, classes, deps),
      })),
    );
  }

  const tests = await testsOf(path, name, deps);
  const names = method ? testMethodNamesFor(method.name) : [];
  const classes = method?.className ? testClassNamesFor(method.className) : [];
  const items: ChooserItem[] = tests.map((p) => ({
    kind: "target",
    label: basename(p),
    detail: relLabel(root, dirname(p)),
    run: () => openMethod(p, names, classes, deps),
  }));
  // Rust unit tests live in the file's own `#[cfg(test)]` module.
  const inFile = path.endsWith(".rs") ? rustTestModuleOffset(text) : null;
  if (inFile !== null)
    items.unshift({
      kind: "target",
      label: "mod tests",
      detail: `${name} (#[cfg(test)])`,
      run: () => deps.open(path, inFile),
    });
  if (items.length === 1) return void (await items[0]!.run());
  deps.choose(tx`Choose Test for ${stem} (${items.length} found)`, [...items, createItem(path, name, tests, deps)]);
}

/** Tests of the subject file `path`, best first (none on the test side). */
async function testsOf(path: string, name: string, deps: TestNavDeps): Promise<string[]> {
  const roots = deps.roots();
  const below = belowRoot(deps.projectRoot(), roots);
  const groups = [testNamesFor(name), ...fallbackTestNamesFor(name)];
  const found = await findInGroups(path, groups, (p) => isTestSide(p, roots), below, deps);
  return rankCandidates(path, found, below);
}

function createItem(path: string, name: string, tests: readonly string[], deps: TestNavDeps): ChooserItem {
  const roots = deps.roots();
  const root = deps.projectRoot();
  const test = splitName(newTestName(name));
  const directory = testDirectoryFor(path, root, roots);
  return {
    kind: "create",
    label: "Create New Test…",
    run: () =>
      path.endsWith(".rs")
        ? deps.createRustTestModule()
        : path.endsWith(".py") && deps.createPythonTest
          ? deps.createPythonTest({ existing: tests[0] ?? null, path: `${directory}/${newTestName(name)}` })
          : deps.createTest({
              directory,
              name: test.stem,
              extension: test.ext.replace(/^\./, ""),
              subject: name,
            }),
  };
}

/** Create Test… on a subject file: what "Create New Test…" in the Test chooser does, without the chooser. */
export async function createTestFor(path: string, deps: TestNavDeps): Promise<void> {
  if (isTestSide(path, deps.roots())) return deps.hint("This is a test file");
  const name = await subjectFileName(path, deps);
  await createItem(path, name, await testsOf(path, name, deps), deps).run();
}
