/**
 * Python inheritance inspections: circular inheritance, `@override` consistency, abstract
 * methods a class leaves unimplemented, overrides that only forward to the base, and methods
 * that may be static.
 *
 * The rules read the IDE's inheritance graph (`inheritanceGraph.ts`) plus the facts the
 * Python parser reports for a document (`docPythonFacts`). Nothing here parses source text,
 * and a rule stays silent whenever the graph cannot decide: a base the project does not
 * contain (`dict`, a library class) may declare or implement anything, and a missing
 * warning is cheaper than a wrong one.
 */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  inspectionControlProviders,
  intentionProviders,
  onEditorEvent,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { onServerSettled } from "@/editor/lsp/availability";
import { inspectionsAt, setFileDiagnostics, storedDiagnosticsFor } from "@/editor/lsp/diagnostics";
import { lspRequest } from "@/editor/lsp/lsp";
import {
  ancestryResolution,
  declarationKey,
  forgetInheritanceGraph,
  inheritanceGraphPaths,
  updateInheritanceGraphForChanged,
  projectPythonIndex,
  type AncestryResolution,
  type InheritanceGraphPaths,
  type InheritanceIndex,
} from "@/editor/navigation/inheritanceGraph";
import { tx } from "@/platform/i18n";
import {
  PYTHON_ABSTRACT_METHOD_INSPECTION,
  PYTHON_ABSTRACT_METHOD_PRODUCER,
  PYTHON_CIRCULAR_BASES_INSPECTION,
  PYTHON_CIRCULAR_BASES_PRODUCER,
  PYTHON_METHOD_MAY_BE_STATIC_INSPECTION,
  PYTHON_METHOD_MAY_BE_STATIC_PRODUCER,
  PYTHON_OVERRIDE_INSPECTION,
  PYTHON_OVERRIDE_PRODUCER,
  PYTHON_REDUNDANT_OVERRIDE_INSPECTION,
  PYTHON_REDUNDANT_OVERRIDE_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
  producerInspectionId,
} from "@/platform/inspections";
import {
  commands,
  isCancelled,
  isTauri,
  onIdeEvent,
  type ClassInheritance,
  type Diagnostic,
  type OutlineItem,
  type PythonClassFacts,
  type PythonFacts,
  type PythonMethodFacts,
  type Range,
} from "@/platform/ipc";
import { pythonFactsOf } from "./pythonFacts";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";
import { makeMethodStatic, makeStaticChanges } from "./makeStatic";

/** The inspection producers, one per rule. */
const PRODUCERS = [
  PYTHON_CIRCULAR_BASES_PRODUCER,
  PYTHON_OVERRIDE_PRODUCER,
  PYTHON_ABSTRACT_METHOD_PRODUCER,
  PYTHON_REDUNDANT_OVERRIDE_PRODUCER,
  PYTHON_METHOD_MAY_BE_STATIC_PRODUCER,
];

/** What the rules read for one document: its own facts and a way to read another file's. */
export interface InheritanceInspectionDeps {
  path: string;
  outline: readonly OutlineItem[];
  facts: PythonFacts;
  index: InheritanceIndex;
  factsOf: (path: string) => Promise<PythonFacts | null>;
  outlineOf: (path: string) => Promise<readonly OutlineItem[]>;
  /** Direct subclasses by [`declarationKey`] of their base (`PythonIndex.subclasses`). */
  subclasses: () => Promise<Map<string, ClassInheritance[]>>;
  /** Producers whose inspection is on; missing means every rule runs. */
  enabled?: ReadonlySet<string>;
}

const isDunder = (name: string) => name.startsWith("__") && name.endsWith("__");
const baseName = (name: string) => name.replace(/\s*[(<].*$/, "");
const sameNames = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((name, i) => name === b[i]);

/** One class of the document: its graph declaration, its facts and its members. */
interface ClassView {
  decl: ClassInheritance;
  facts: PythonClassFacts;
  /** Names the class itself declares: methods, fields, properties, nested types. */
  members: ReadonlySet<string>;
  /** How deep the ancestry stays inside the project (`Infinity`: all of it). */
  firstUnresolvedDepth: number;
}

/** Everything the rules need for one document, with every project read memoised. */
class ProjectView {
  private facts = new Map<string, Promise<PythonFacts | null>>();
  private outlines = new Map<string, Promise<readonly OutlineItem[]>>();
  private ancestry = new Map<string, Promise<AncestryResolution>>();

  /**
   * The graph's declarations of this document paired with its live classes. An unsaved
   * edit moves classes off the lines the graph indexed: while the classes still read the
   * same names in the same order, they pair up in order; otherwise only by position.
   */
  private readonly declOf = new Map<PythonClassFacts, ClassInheritance>();
  private readonly liveOf = new Map<string, PythonClassFacts>();

  constructor(private readonly deps: InheritanceInspectionDeps) {
    const indexed = [...(deps.index.byPath.get(deps.path) ?? [])].sort(byPosition);
    const live = [...deps.facts.classes].sort((a, b) => byPosition(a.selection.start, b.selection.start));
    const inOrder = indexed.length === live.length && indexed.every((c, i) => c.name === live[i]!.name);
    for (const [i, facts] of live.entries()) {
      const decl = inOrder
        ? indexed[i]!
        : indexed.find((c) => c.line === facts.selection.start.line && c.col === facts.selection.start.col);
      if (!decl) continue;
      this.declOf.set(facts, decl);
      this.liveOf.set(declarationKey(decl), facts);
    }
  }

  /** The document's classes, in declaration order, skipping ones the graph does not match. */
  async classes(): Promise<ClassView[]> {
    const out: ClassView[] = [];
    for (const facts of this.deps.facts.classes) {
      const decl = this.declarationOf(facts);
      if (!decl) continue;
      const item = classItem(this.deps.outline, facts);
      // oxlint-disable-next-line no-await-in-loop -- classes stay in declaration order while ancestryOf fills the shared memo cache
      const { firstUnresolvedDepth } = await this.ancestryOf(decl);
      out.push({ decl, facts, members: memberNames(item, facts), firstUnresolvedDepth });
    }
    return out;
  }

  /** The ancestors of `cls`, with the depth each sits at. */
  ancestors(cls: ClassView): Promise<AncestryResolution["ancestors"]> {
    return this.ancestryOf(cls.decl).then((r) => r.ancestors);
  }

  /** Whether the whole chain resolved inside the project. */
  complete(cls: ClassView): boolean {
    return cls.firstUnresolvedDepth === Infinity;
  }

  /** Whether the chain is trustworthy at `depth`: no foreign base sits above it. */
  knownTo(cls: ClassView, depth: number): boolean {
    return cls.firstUnresolvedDepth > depth;
  }

  async methodsOf(decl: ClassInheritance): Promise<PythonMethodFacts[]> {
    if (decl.path === this.deps.path) return this.liveOf.get(declarationKey(decl))?.methods ?? [];
    const facts = await this.factsOf(decl.path);
    return facts?.classes.find((c) => sameDeclaration(c, decl))?.methods ?? [];
  }

  /** Whether a class below `cls` (transitively) declares `name`. */
  async overriddenBelow(cls: ClassView, name: string): Promise<boolean> {
    const subclasses = await this.deps.subclasses();
    const seen = new Set<string>();
    const queue = [cls.decl];
    for (const decl of queue) {
      for (const sub of subclasses.get(declarationKey(decl)) ?? []) {
        const key = declarationKey(sub);
        if (seen.has(key)) continue;
        seen.add(key);
        // oxlint-disable-next-line no-await-in-loop -- BFS with a shared `seen` set; the first subclass declaring the name ends the search
        if ((await this.membersOf(sub)).has(name) || (await this.methodsOf(sub)).some((m) => m.name === name))
          return true;
        queue.push(sub);
      }
    }
    return false;
  }

  async membersOf(decl: ClassInheritance): Promise<ReadonlySet<string>> {
    if (decl.path === this.deps.path) {
      const live = this.liveOf.get(declarationKey(decl));
      return memberNames(live ? classItem(this.deps.outline, live) : null, live);
    }
    const [outline, facts] = await Promise.all([this.outlineOf(decl.path), this.factsOf(decl.path)]);
    const item = outline.find(
      (i) =>
        i.kind === "class" && i.selection_range.start.line === decl.line && i.selection_range.start.col === decl.col,
    );
    return memberNames(
      item ?? null,
      facts?.classes.find((c) => sameDeclaration(c, decl)),
    );
  }

  private declarationOf(facts: PythonClassFacts): ClassInheritance | null {
    return this.declOf.get(facts) ?? null;
  }

  private factsOf(path: string): Promise<PythonFacts | null> {
    return memo(this.facts, path, () => this.deps.factsOf(path));
  }

  private outlineOf(path: string): Promise<readonly OutlineItem[]> {
    return memo(this.outlines, path, () => this.deps.outlineOf(path));
  }

  private ancestryOf(decl: ClassInheritance): Promise<AncestryResolution> {
    return memo(this.ancestry, declarationKey(decl), () => ancestryResolution(this.deps.index, decl));
  }
}

const byPosition = (a: { line: number; col: number }, b: { line: number; col: number }) =>
  a.line - b.line || a.col - b.col;

function memo<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  let pending = cache.get(key);
  if (!pending) {
    pending = read();
    cache.set(key, pending);
  }
  return pending;
}

/** Like `memo`, but drops a failed read so the next run asks again. */
function memoRead<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  let pending = cache.get(key);
  if (!pending) {
    const entry: Promise<T> = read();
    cache.set(key, entry);
    pending = entry;
    void entry.then(
      () => {},
      () => {
        if (cache.get(key) === entry) cache.delete(key);
      },
    );
  }
  return pending;
}

/** The names a class declares: methods, fields, properties, nested types, attributes its methods assign. */
function memberNames(item: OutlineItem | null, facts?: PythonClassFacts): ReadonlySet<string> {
  return new Set([...(item?.children ?? []).map((child) => baseName(child.name)), ...(facts?.attributes ?? [])]);
}

function classItem(outline: readonly OutlineItem[], cls: PythonClassFacts): OutlineItem | null {
  const find = (items: readonly OutlineItem[]): OutlineItem | null => {
    for (const item of items) {
      if (
        item.kind === "class" &&
        item.selection_range.start.line === cls.selection.start.line &&
        item.selection_range.start.col === cls.selection.start.col
      ) {
        return item;
      }
      const deeper = find(item.children);
      if (deeper) return deeper;
    }
    return null;
  };
  return find(outline);
}

function sameDeclaration(cls: PythonClassFacts, decl: ClassInheritance): boolean {
  return cls.selection.start.line === decl.line && cls.selection.start.col === decl.col;
}

/** Everything the rules produce for one document. */
export async function inheritanceDiagnostics(deps: InheritanceInspectionDeps): Promise<Diagnostic[]> {
  const view = new ProjectView(deps);
  const runs = (producer: string) => deps.enabled?.has(producer) ?? true;
  const out: Diagnostic[] = [];
  for (const cls of await view.classes()) {
    // A class whose header changed since the graph was indexed is skipped: every rule
    // below would reason about a parent the source no longer names.
    if (!sameNames(cls.facts.bases, cls.decl.bases)) continue;
    // oxlint-disable-next-line no-await-in-loop -- ordered analysis pass; diagnostics append in producer order
    if (runs(PYTHON_CIRCULAR_BASES_PRODUCER)) out.push(...(await circularInheritance(view, cls)));
    // A method may live on any ancestor: only a fully known chain can say it does not.
    // oxlint-disable-next-line no-await-in-loop -- ordered analysis pass; diagnostics append in producer order
    if (runs(PYTHON_OVERRIDE_PRODUCER) && view.complete(cls)) out.push(...(await unusedOverride(view, cls)));
    // oxlint-disable-next-line no-await-in-loop -- ordered analysis pass; diagnostics append in producer order
    if (runs(PYTHON_REDUNDANT_OVERRIDE_PRODUCER)) out.push(...(await redundantOverride(view, cls)));
    // oxlint-disable-next-line no-await-in-loop -- ordered analysis pass; diagnostics append in producer order
    if (runs(PYTHON_ABSTRACT_METHOD_PRODUCER)) out.push(...(await missingAbstractMethods(view, cls)));
    // A method may override one a foreign base declares: only a fully known chain can say it does not.
    if (runs(PYTHON_METHOD_MAY_BE_STATIC_PRODUCER) && view.complete(cls))
      // oxlint-disable-next-line no-await-in-loop -- ordered analysis pass; diagnostics append in producer order
      out.push(...(await mayBeStatic(view, cls, deps.path)));
  }
  return out;
}

/** A class that (transitively) inherits from itself: Python raises at import time. */
async function circularInheritance(view: ProjectView, cls: ClassView): Promise<Diagnostic[]> {
  const ancestors = await view.ancestors(cls);
  if (!ancestors.some((a) => declarationKey(a.decl) === declarationKey(cls.decl))) return [];
  return [
    problem(
      cls.facts.selection,
      PYTHON_CIRCULAR_BASES_INSPECTION,
      "error",
      tx`Circular inheritance: '${cls.facts.name}' inherits from itself`,
    ),
  ];
}

/** `@override` on a method no ancestor declares: a typo, or a base that changed name. */
async function unusedOverride(view: ProjectView, cls: ClassView): Promise<Diagnostic[]> {
  const out: Diagnostic[] = [];
  for (const method of cls.facts.methods) {
    if (!method.overrideDecorated || isDunder(method.name)) continue;
    // oxlint-disable-next-line no-await-in-loop -- one method at a time so diagnostics keep declaration order; the memoised view is concurrency-safe
    if (await declaredInAncestry(view, cls, method.name)) continue;
    out.push(
      problem(
        method.selection,
        PYTHON_OVERRIDE_INSPECTION,
        "warning",
        tx`Method '${method.name}' is marked @override but no base class declares it`,
      ),
    );
  }
  return out;
}

/** pytest's and unittest's naming: test methods take `self` without needing it. */
const isTestFile = (path: string) => /(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/.test(path);

/**
 * Methods whose body never names the receiver (the parser decides, `unusedReceiver`), unless
 * they override a base's or a subclass overrides them (the instance method is then part of a
 * polymorphic call), or they are test code.
 */
async function mayBeStatic(view: ProjectView, cls: ClassView, path: string): Promise<Diagnostic[]> {
  if (isTestFile(path) || cls.facts.name.startsWith("Test")) return [];
  const out: Diagnostic[] = [];
  for (const method of cls.facts.methods) {
    if (!method.unusedReceiver || method.name.startsWith("test")) continue;
    // oxlint-disable-next-line no-await-in-loop -- ancestry checks share the memoised view; the first hit skips this method
    if ((await declaredInAncestry(view, cls, method.name)) || (await view.overriddenBelow(cls, method.name))) continue;
    out.push(
      problem(
        method.selection,
        PYTHON_METHOD_MAY_BE_STATIC_INSPECTION,
        "info",
        tx`Method '${method.name}' may be static`,
      ),
    );
  }
  return out;
}

/** Abstract methods of the ancestry that no class on the way down implements. */
async function missingAbstractMethods(view: ProjectView, cls: ClassView): Promise<Diagnostic[]> {
  // A class that is itself abstract (it declares abstract methods, or names `ABC` or
  // `Protocol` as a base) leaves the implementing to its subclasses.
  if (cls.facts.methods.some((m) => m.abstractMethod) || cls.facts.bases.some((b) => b === "ABC" || b === "Protocol"))
    return [];
  const out: Diagnostic[] = [];
  const reported = new Set<string>();
  for (const ancestor of await view.ancestors(cls)) {
    // A foreign base above the declarer cannot override it: Python's MRO puts it later.
    if (!view.knownTo(cls, ancestor.depth - 1)) continue;
    // oxlint-disable-next-line no-await-in-loop -- ancestor methods are read in MRO order into the shared `reported` set
    for (const method of await view.methodsOf(ancestor.decl)) {
      const name = method.name;
      if (!method.abstractMethod || reported.has(name) || cls.members.has(name)) continue;
      // oxlint-disable-next-line no-await-in-loop -- the nearest concrete implementation wins; later ancestors are still in MRO order
      if (await implementedAbove(view, cls, ancestor.depth, name)) continue;
      reported.add(name);
      out.push(
        problem(
          cls.facts.selection,
          PYTHON_ABSTRACT_METHOD_INSPECTION,
          "warning",
          tx`Class '${cls.facts.name}' does not implement abstract method '${name}'`,
        ),
      );
    }
  }
  return out;
}

/** Whether an ancestor nearer than `declarer` implements `name` concretely. */
async function implementedAbove(
  view: ProjectView,
  cls: ClassView,
  declarerDepth: number,
  name: string,
): Promise<boolean> {
  for (const ancestor of await view.ancestors(cls)) {
    if (ancestor.depth >= declarerDepth) return false;
    if (!view.knownTo(cls, ancestor.depth - 1)) return true;
    // oxlint-disable-next-line no-await-in-loop -- nearest ancestor first; a method found here returns before reading further
    const method = (await view.methodsOf(ancestor.decl)).find((m) => m.name === name);
    if (method) return !method.abstractMethod;
    // oxlint-disable-next-line no-await-in-loop -- an attribute on a nearer ancestor resolves the search immediately
    if ((await view.membersOf(ancestor.decl)).has(name)) return true;
  }
  return false;
}

/** A method whose body the inherited method already provides. */
async function redundantOverride(view: ProjectView, cls: ClassView): Promise<Diagnostic[]> {
  const out: Diagnostic[] = [];
  for (const method of cls.facts.methods) {
    // oxlint-disable-next-line no-await-in-loop -- one method at a time so diagnostics keep declaration order; the memoised view is concurrency-safe
    const inherited = await inheritedMethod(view, cls, method.name);
    // A foreign base below the declarer cannot change which method runs: MRO puts it later.
    if (!inherited || !view.knownTo(cls, inherited.depth)) continue;
    if (inherited.method.abstractMethod || !redundantBody(method, inherited.method)) continue;
    out.push(
      problem(
        method.selection,
        PYTHON_REDUNDANT_OVERRIDE_INSPECTION,
        "info",
        tx`Redundant override of '${method.name}'`,
      ),
    );
  }
  return out;
}

/**
 * Whether deleting `override` keeps what it does: it is a no-op over a no-op, or it forwards
 * exactly its own parameters to the inherited method (a bare call only when the inherited
 * method returns nothing, so discarding its value changes nothing).
 */
function redundantBody(override: PythonMethodFacts, base: PythonMethodFacts): boolean {
  if (override.body.kind === "empty") return base.body.kind === "empty";
  if (override.body.kind !== "superCall") return false;
  if (override.body.target !== override.name) return false;
  if (!override.params || !base.params) return false;
  if (!sameNames(base.params, override.params)) return false;
  // `super().m()` forwards every parameter but the receiver.
  if (!sameNames(override.body.args, override.params.slice(1))) return false;
  return override.body.returns || base.body.kind === "empty";
}

/** The nearest ancestor's method `name`. */
async function inheritedMethod(
  view: ProjectView,
  cls: ClassView,
  name: string,
): Promise<{ method: PythonMethodFacts; depth: number } | null> {
  for (const ancestor of await view.ancestors(cls)) {
    // oxlint-disable-next-line no-await-in-loop -- nearest ancestor wins; stop at the first declaration found
    const found = (await view.methodsOf(ancestor.decl)).find((m) => m.name === name);
    if (found) return { method: found, depth: ancestor.depth };
  }
  return null;
}

/** Whether any ancestor declares `name`, as a member or a method. */
async function declaredInAncestry(view: ProjectView, cls: ClassView, name: string): Promise<boolean> {
  for (const ancestor of await view.ancestors(cls)) {
    // oxlint-disable-next-line no-await-in-loop -- nearest ancestor first; the first declaration ends the search
    if ((await view.membersOf(ancestor.decl)).has(name)) return true;
    // oxlint-disable-next-line no-await-in-loop -- only reached when the nearer ancestor had no such member
    if ((await view.methodsOf(ancestor.decl)).some((m) => m.name === name)) return true;
  }
  return false;
}

const problem = (range: Range, producer: string, severity: Diagnostic["severity"], message: string): Diagnostic => ({
  range,
  severity,
  message,
  source: "Python",
  code: producer,
});

// --- the editor plugin -------------------------------------------------------

const DEBOUNCE_MS = 500;
const SOURCE = "Python";

interface DocumentRefresh {
  refresh: () => void;
  /** Forgets related-file reads whose path changed on disk or in an editor. */
  invalidate: (paths: readonly string[]) => void;
  /** Forgets every related-file read (a server settled). */
  clearCachedReads: () => void;
  /** Whether changing these Python files can affect this document. */
  affectedBy: (changed: readonly string[], graphPaths: InheritanceGraphPaths | null) => boolean;
}

const refreshables = new Set<DocumentRefresh>();
let watching = false;

/** Python files are the ones that change this inheritance graph. */
const isPythonFile = (path: string) => path.endsWith(".py") || path.endsWith(".pyi");

/** One subscription per window: re-runs the open documents a change can affect. */
function watchChanges() {
  if (watching) return;
  watching = true;
  const refreshAll = () => {
    for (const refresh of refreshables) refresh.refresh();
  };
  onIdeEvent("fsChanged", (e) => {
    const changed = [...e.created, ...e.modified, ...e.removed];
    // A save of open documents patches their entries instead of refetching the whole graph.
    updateInheritanceGraphForChanged(changed);
    const pythonChanged = changed.filter(isPythonFile);
    if (!pythonChanged.length) return;
    for (const refresh of refreshables) refresh.invalidate(changed);
    const paths = inheritanceGraphPaths();
    if (!paths) {
      refreshAll();
      return;
    }
    void paths.then((known) => {
      for (const refresh of refreshables) if (refresh.affectedBy(pythonChanged, known)) refresh.refresh();
    });
  });
  onServerSettled(() => {
    forgetInheritanceGraph();
    for (const refresh of refreshables) refresh.clearCachedReads();
    refreshAll();
  });
  // Switching an inspection on or off in Settings applies to the open documents too: the
  // rules read the profile when they run, so a change must schedule a run.
  subscribeInspectionProfile(refreshAll);
  // Related-file facts and outlines of an edited or closed document may be stale.
  onEditorEvent((e) => {
    if (e.type !== "docChanged" && e.type !== "docClosed" && e.type !== "docSaved") return;
    for (const refresh of refreshables) refresh.invalidate([e.path]);
  });
}

/** The producers whose inspection is on in the profile in effect. */
function enabledProducers(): Set<string> {
  const profile = inspectionProfile();
  return new Set(
    PRODUCERS.filter((producer) => {
      const id = producerInspectionId(producer);
      return profile[id]?.enabled ?? enabledByDefault(id);
    }),
  );
}

/** The inspection id -> producer, for applying the profile to what the rules produced. */
const PRODUCER_OF = new Map(PRODUCERS.map((producer) => [producerInspectionId(producer), producer]));

/** Applies the profile in effect to `diagnostics` (their `code` is the inspection id). */
function applyProfileTo(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  const profile = inspectionProfile();
  const grouped = new Map<string, Diagnostic[]>();
  for (const diagnostic of diagnostics) {
    const id = diagnostic.code ?? "";
    grouped.set(id, [...(grouped.get(id) ?? []), diagnostic]);
  }
  return [...grouped].flatMap(([id, items]) => [
    ...(applyProfile(profile, PRODUCER_OF.get(id) ?? id, items) as readonly Diagnostic[]),
  ]);
}

const sameDiagnostics = (a: readonly Diagnostic[], b: readonly Diagnostic[]): boolean =>
  a.length === b.length &&
  a.every((d, i) => {
    const other = b[i]!;
    return (
      d.range.start.line === other.range.start.line &&
      d.range.start.col === other.range.start.col &&
      d.range.end.line === other.range.end.line &&
      d.range.end.col === other.range.end.col &&
      d.severity === other.severity &&
      d.message === other.message &&
      d.source === other.source &&
      d.code === other.code &&
      d.unnecessary === other.unnecessary &&
      d.deprecated === other.deprecated &&
      d.server === other.server &&
      (d as Diagnostic & { typo?: boolean }).typo === (other as Diagnostic & { typo?: boolean }).typo
    );
  });

const viewers = new Map<string, number>();
/** Each editor view's facts of the last run, for the ⌥↵ Suppress rows. */
const latestFacts = new WeakMap<EditorView, FactsOf>();
const hasClass = (items: readonly OutlineItem[]): boolean =>
  items.some((item) => item.kind === "class" || hasClass(item.children));

/** Runs the inspections on Python documents and publishes them as local diagnostics. */
export function pythonInheritanceExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.doc < 0) return [];
  watchChanges();
  const suppress = inspectionControlProviders.of((view, id) => suppressControls(view, id, latestFacts.get(view)));
  // Make method static, on a method this run reported.
  const makeStatic = (view: EditorView, from: number): ContributedIntention[] => {
    // After an edit, the facts and the problems' ranges are stale until the next run.
    const latest = latestFacts.get(view);
    if (!latest || latest.doc !== view.state.doc) return [];
    const reported = inspectionsAt(ctx.path, latest.doc, from).some(
      (i) => i.id === PYTHON_METHOD_MAY_BE_STATIC_INSPECTION,
    );
    const fix = reported ? makeStaticChanges(latest.doc, latest.facts, from) : null;
    return fix
      ? [
          {
            id: "python.make-static",
            label: "Make method static",
            quickFix: true,
            run: () => {
              if (view.state.doc === latest.doc) void makeMethodStatic(view, ctx.path, ctx.doc, fix);
            },
          },
        ]
      : [];
  };
  const fixes = [
    quickFixProviders.of(makeStatic),
    intentionProviders.of((view) => makeStatic(view, view.state.selection.main.head)),
  ];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    viewers.set(ctx.path, (viewers.get(ctx.path) ?? 0) + 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sequence = 0;
    let disposed = false;
    let activeOutlines = new WeakMap<Text, OutlineItem[]>();
    const relatedFacts = new Map<string, Promise<PythonFacts>>();
    const relatedOutlines = new Map<string, Promise<OutlineItem[]>>();
    let relatedPaths = new Set<string>();
    let lastPublished: readonly Diagnostic[] | null = null;

    const publish = (items: readonly Diagnostic[]) => {
      // An external clear (project switch, `setFileDiagnostics(..., [])`) drops what was
      // last published: an identical run must publish again to restore it.
      if (
        lastPublished &&
        sameDiagnostics(lastPublished, items) &&
        sameDiagnostics(lastPublished, storedDiagnosticsFor(ctx.path, SOURCE))
      )
        return;
      lastPublished = items;
      setFileDiagnostics(ctx.path, SOURCE, [...items]);
    };

    const run = async () => {
      const enabled = enabledProducers();
      if (!enabled.size) {
        relatedPaths = new Set();
        publish([]);
        return;
      }
      const mine = ++sequence;
      const text = view.state.doc;
      try {
        const facts = await pythonFactsOf(ctx.doc, text);
        if (disposed || mine !== sequence || view.state.doc !== text) return;
        // Every rule is about a class: no class, nothing to fetch the outline or graph for.
        if (!facts.classes.length) {
          latestFacts.delete(view);
          relatedPaths = new Set();
          publish([]);
          return;
        }
        let outline = activeOutlines.get(text);
        if (!outline) {
          const fetched = await lspRequest(() => commands.docOutline(ctx.doc));
          if (view.state.doc === text) activeOutlines.set(text, fetched);
          outline = fetched;
        }
        if (disposed || mine !== sequence || view.state.doc !== text) return;
        // The outline can lag behind the parser while a server settles: stay silent when it
        // still has no class, as before.
        if (!hasClass(outline)) {
          latestFacts.delete(view);
          relatedPaths = new Set();
          publish([]);
          return;
        }
        const project = await projectPythonIndex();
        const reads = new Set<string>();
        const found = await inheritanceDiagnostics({
          path: ctx.path,
          outline,
          facts,
          index: project.index,
          enabled,
          factsOf: (path) => {
            reads.add(path);
            return memoRead(relatedFacts, path, () => lspRequest(() => commands.docPythonFactsAt(path))).catch(
              (): PythonFacts | null => null,
            );
          },
          outlineOf: (path) => {
            reads.add(path);
            return memoRead(relatedOutlines, path, () => lspRequest(() => commands.docPythonOutlineAt(path))).catch(
              (): readonly OutlineItem[] => [],
            );
          },
          subclasses: project.subclasses,
        });
        relatedPaths = reads;
        if (disposed || mine !== sequence || view.state.doc !== text) return;
        latestFacts.set(view, { facts, doc: text });
        // `# noinspection` comments, then the profile, decide what is shown and how strongly.
        const shown = found.filter((d) => !isSuppressed(d, facts.suppressions));
        publish(applyProfileTo(shown));
      } catch (e) {
        if (!isCancelled(e)) console.debug("[inheritanceInspections]", e);
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      sequence++;
      timer = setTimeout(() => void run(), DEBOUNCE_MS);
    };
    const refresh = () => schedule();
    const refreshable: DocumentRefresh = {
      refresh,
      invalidate: (paths) => {
        for (const path of paths) {
          relatedFacts.delete(path);
          relatedOutlines.delete(path);
        }
      },
      clearCachedReads: () => {
        // A settled server may answer document symbols differently than before (or than the
        // syntax fallback did), so the active outline is read again too.
        activeOutlines = new WeakMap();
        relatedFacts.clear();
        relatedOutlines.clear();
      },
      affectedBy: (changed, graphPaths) =>
        graphPaths === null ||
        changed.some((path) => path === ctx.path || relatedPaths.has(path) || graphPaths.has(path)),
    };
    refreshables.add(refreshable);
    schedule();

    return {
      update: (update) => {
        if (update.docChanged) schedule();
      },
      destroy: () => {
        disposed = true;
        clearTimeout(timer);
        refreshables.delete(refreshable);
        lastPublished = null;
        const left = (viewers.get(ctx.path) ?? 1) - 1;
        if (left > 0) {
          viewers.set(ctx.path, left);
          return;
        }
        viewers.delete(ctx.path);
        setFileDiagnostics(ctx.path, SOURCE, []);
      },
    };
  });
  return [plugin, suppress, fixes];
}
