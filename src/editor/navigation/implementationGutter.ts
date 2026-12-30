/**
 * Gutter icons for inheritance: "is implemented / overridden" (↓) on types and
 * methods with implementations or overriders, "implements / overrides" (↑) on
 * methods with a super method. Clicking one navigates to its single target or
 * opens the targets chooser.
 *
 * Generic over language servers: ↓ comes from implementation requests (one
 * cancellable batch per pass), ↑ from the type hierarchy and the supertypes'
 * document symbols (as Super Method, ⌘U). One debounced pass after edits /
 * scrolling asks the declarations in and near the viewport first, then the rest
 * of the file in batches; results are cached per document text, and markers
 * follow their lines in between.
 * The cache outlives the editor view (switching tabs remounts it) until other
 * files change, a language server settles or its classpath changes: on some servers (jdtls) every
 * implementation search walks the whole workspace, so asking again is costly.
 * In library sources automatic inheritor searches are answered for Java alone: java-analyzer
 * has them indexed, and jdtls looks up the declarations visible in the gutter. Explicit Go to
 * Implementation still answers everywhere.
 */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { iconAreaSource, mapLineStart } from "@/editor/core/cm/iconArea";
import { gutterIconsOn, localAppearanceField } from "@/editor/core/cm/localAppearance";
import { editorsFor, isLibrarySource, shownAgain, type EditorDocContext } from "@/editor/api";
import { docOf, debounce, isUnavailable, lspRequest } from "@/editor/lsp/lsp";
import { anyServerBusy, featureBackoff, onServerSettled } from "@/editor/lsp/availability";
import { inForeground, onForeground } from "@/editor/lsp/foreground";
import { readManyFileLines, withDocument } from "@/editor/lsp/files";
import { locationItems, navigateTo, pinToFind, startGesture } from "@/editor/lsp/navigation";
import { openPopup, type ListPopupItem } from "@/editor/lsp/popupStore";
import type { DeclarationTarget } from "@/editor/lsp/syntaxFallback";
import {
  commands,
  isCancelled,
  nextRequestId,
  onIdeEvent,
  type ClassInheritance,
  type EventOf,
  type DocId,
  type GotoKind,
  type HierarchyItem,
  type Location,
  type OutlineItem,
  type Pos,
  type RequestId,
} from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { editorPrefs, type EditorExtras } from "@/platform/editorSettings";
import { insideAnyOf } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { isExtractedJdkSource, requestLibrarySourceOrigin } from "@/platform/libraryOrigin";
import { gutterIconMarkup } from "@/ui";
import {
  MARKER_ICONS,
  candidateKey,
  implementsMarker,
  inheritorsMarker,
  markerCandidates,
  rustRequired,
  rustSelfType,
  rustSupersMarker,
  supersMarker,
  withoutSelf,
  type LineMarker,
  type MarkerCandidate,
  type MarkerGroup,
} from "./lineMarkers";
import { overridersInType, superMethodTargets, type SuperDeps } from "./structureNav";
import { isPythonPath } from "./pythonHierarchy";
import {
  classLocation,
  declarationKey,
  forgetInheritanceGraph,
  isPythonFile,
  invalidatePythonImports,
  updateInheritanceGraphForChanged,
  methodInOutline,
  projectPythonIndex,
  type InheritanceIndex,
} from "./inheritanceGraph";
import styles from "./LineMarkers.module.css";

/** Lines above / below the viewport that are asked with it. */
const MARGIN_LINES = 60;
const BATCH_SIZE = 60;
const DEBOUNCE_MS = 500;
const gutterBackoff = featureBackoff();
const MAX_CACHED_DOCS = 32;

export interface DocMarkers {
  doc: Text;
  library: boolean;
  cache: MarkerCache;
  outline: { items: OutlineItem[]; candidates: MarkerCandidate[] } | null;
  /** `changes` when the cache was started. */
  changes: number;
}

/** Marker caches by path, most recently used last. */
const docMarkers = new Map<string, DocMarkers>();
/**
 * Bumped when other files may have changed (edited in an editor; saved, created or removed
 * on disk): every document's cached answers may be stale then.
 */
let changes = 0;
const live = new Set<MarkersPlugin>();
let watching = false;

/**
 * Answers about files no editor has open (a supertype's outline and supertypes), kept across
 * passes until a file changes on disk or a server settles: their text is the disk's. Asked
 * again, each pass opened and closed every such file on the server, once per pause in typing.
 */
const closedFileAnswers = new Map<string, { path: string; answer: unknown }>();
let closedFileGeneration = 0;
const MAX_CLOSED_FILE_ANSWERS = 256;

function forgetClosedFileAnswers() {
  closedFileAnswers.clear();
  closedFileGeneration++;
}

/**
 * Forgets what the change of `paths` may have outdated: all but the JDK's classes, and those too when
 * their files changed, as an answer holds positions in other files. Opening `Object.java` on
 * java-analyzer and closing it again drops its usage counts, so every change of any file made it
 * count the open document's usages anew.
 */
function forgetChangedFileAnswers(paths: readonly string[]) {
  const changed = insideAnyOf(paths);
  if (
    paths.some(isExtractedJdkSource) ||
    [...closedFileAnswers.values()].some(({ path }) => isExtractedJdkSource(path) && changed(path))
  )
    return forgetClosedFileAnswers();
  for (const [key, { path }] of closedFileAnswers) if (!isExtractedJdkSource(path)) closedFileAnswers.delete(key);
  closedFileGeneration++;
}

function askClosedFile<T>(key: string, path: string, ask: () => Promise<T>): Promise<T> {
  if (editorsFor(path).length) return ask();
  const known = closedFileAnswers.get(key);
  if (known) return Promise.resolve(known.answer as T);
  const generation = closedFileGeneration;
  return ask().then((answer) => {
    if (generation === closedFileGeneration && !editorsFor(path).length) {
      closedFileAnswers.set(key, { path, answer });
      if (closedFileAnswers.size > MAX_CLOSED_FILE_ANSWERS)
        closedFileAnswers.delete(closedFileAnswers.keys().next().value!);
    }
    return answer;
  });
}

/** Build output and tool folders: their changes add no implementations. */
const OUTPUT_PATH =
  /(?:^|[\\/])(?:\.git|\.gradle|\.idea|\.openidea|node_modules|target|build|out|bin)(?:[\\/]|$)|\.class$/;

/** Whether changes to `paths` can invalidate cached markers. */
export function affectsMarkers(paths: readonly string[]): boolean {
  return paths.some((p) => !OUTPUT_PATH.test(p));
}

/**
 * The only file an `fsChanged` wrote, null with several of them or a removal. For an open
 * document it is a save, which leaves its text as it was, or an outside change, which also
 * reaches it as an edit. `created` counts: macOS reports the save of a recently created or
 * atomically replaced file so.
 */
export function onlyWritten(e: Pick<EventOf<"fsChanged">, "created" | "modified" | "removed">): string | null {
  const [path, ...others] = new Set([...e.created, ...e.modified]);
  return path && !others.length && !e.removed.length ? path : null;
}

/**
 * The Python inheritance graph of the open project, shared by every document and kept
 * across edits: it is a whole-project index answer, not a per-document one, so scanning
 * it again for each edit would walk every Python file again. Dropped when other files
 * change or a server settles (the index may have moved on).
 */
/** Subscribes once per window and stays subscribed, so the settle echo guard survives remounts. */
export function watchChanges() {
  if (watching) return;
  watching = true;
  onIdeEvent("fsChanged", (e) => {
    const paths = [...e.created, ...e.modified, ...e.removed];
    if (!affectsMarkers(paths)) return;
    const written = onlyWritten(e);
    // Python answers come from the graph, which has the edited classes only once they are saved.
    const saved = written && !isPythonFile(written) ? docMarkers.get(written) : undefined;
    const current = saved?.changes === changes;
    changes++;
    if (saved && current) saved.changes = changes;
    forgetChangedFileAnswers(paths);
    // A save of open documents patches their entries instead of refetching the whole graph.
    updateInheritanceGraphForChanged(paths);
    // A class added, moved or removed changes the targets and tooltips of the open
    // documents: re-render them instead of waiting for an edit or a settling server.
    for (const plugin of live) if (viewStale(plugin.view)) plugin.refreshSoon();
  });
  // Answers (outlines too) given while a server was starting or importing may be incomplete.
  const refreshMarkers = () => {
    docMarkers.clear();
    forgetInheritanceGraph();
    for (const plugin of live) plugin.refreshSoon();
  };
  const refreshCaches = () => {
    forgetClosedFileAnswers();
    refreshMarkers();
  };
  onServerSettled(refreshCaches);
  onIdeEvent("languageServerRemoved", refreshCaches);
  // Asking about closed files opens and closes them on the server, which can make it send
  // another `codeLens` refresh and loop: keep `closedFileAnswers` across those refreshes.
  onIdeEvent("lspRefresh", (e) => {
    if (e.kind === "inheritance") refreshCaches();
    else if (e.kind === "codeLens" || e.kind === "javaClasspath") refreshMarkers();
  });
  // Requests the user waits for go first (Go to Declaration, ⌥↵, a refactoring): in-flight
  // marker requests are cancelled and asked again once the user's request is done.
  onForeground((foreground) => {
    for (const plugin of live) {
      if (foreground) plugin.yieldToNavigation();
      else plugin.resumeAfterNavigation();
    }
  });
}

/** Read-only lookup of a warm marker entry for `doc` at `path`, without mutating the LRU cache. */
export function peekMarkersOf(path: string, doc: Text): DocMarkers | undefined {
  const entry = docMarkers.get(path);
  if (!entry || entry.doc !== doc || entry.changes !== changes || entry.cache.incomplete) return undefined;
  if (entry.library !== isLibrarySource({ path, virtual: false })) return undefined;
  return entry;
}

/** The cache for `doc` at `path`: kept while its text and other files are unchanged. */
export function markersOf(path: string, doc: Text): DocMarkers {
  let entry = docMarkers.get(path);
  // A library source keeps fewer candidates, until its module is linked to the project.
  const library = isLibrarySource({ path, virtual: false });
  if (!entry || entry.doc !== doc || entry.library !== library)
    entry = { doc, library, cache: emptyCache(), outline: null, changes };
  else if (entry.changes !== changes || entry.cache.incomplete) entry = { ...entry, cache: emptyCache(), changes };
  docMarkers.delete(path);
  docMarkers.set(path, entry);
  if (docMarkers.size > MAX_CACHED_DOCS) docMarkers.delete(docMarkers.keys().next().value!);
  return entry;
}

/**
 * The document outline and its marker candidates for one pass, cached on the doc
 * entry the inheritance gutter and the implementations lens share: whichever asks
 * first fills it, and both read the same candidates.
 */
export async function outlinedMarkers(
  ctx: EditorDocContext,
  text: Text,
  entry: DocMarkers,
  stale: () => boolean,
): Promise<NonNullable<DocMarkers["outline"]>> {
  if (!entry.outline) {
    const items = await lspRequest(
      () => commands.docOutline(ctx.doc),
      () => !stale(),
    );
    if (!stale()) {
      const candidates = markerCandidates(items, (l) => (l < text.lines ? text.line(l + 1).text : ""), {
        implicitInterfaces: ctx.language === "go",
        rustTraits: ctx.language === "rust",
      });
      const library = isLibrarySource(ctx);
      const indexed = library && ctx.language === "java" && (await indexedLibrarySource(ctx.path));
      const indexedMethods = indexed && !stale() && (await usesJavaAnalyzer(ctx.doc));
      const jdt = ctx.path.startsWith("jdt:");
      if (!stale()) {
        entry.outline = {
          items,
          candidates: !library
            ? candidates
            : jdt
              ? jdtLibraryCandidates(candidates)
              : libraryCandidates(candidates, indexed, indexedMethods),
        };
      }
    }
  }
  return entry.outline!;
}

function markersStale(path: string, doc: Text): boolean {
  const entry = docMarkers.get(path);
  return !entry || entry.doc !== doc || entry.changes !== changes || !!entry.cache.incomplete;
}

/** Whether the answers kept for `view`'s document are out of date. */
export function viewStale(view: EditorView): boolean {
  const ctx = docOf(view);
  return !ctx || markersStale(ctx.path, view.state.doc);
}

/** Records that other files may have changed (tests). */
export function noteOtherChanges() {
  changes++;
}

/** Settings › Editor › General › Gutter Icons groups that are on. */
export function enabledGroups(
  prefs: Pick<EditorExtras, "showGutterIcons" | "gutterIconsDisabled">,
  state?: EditorState,
): Set<MarkerGroup> {
  const on = (group: MarkerGroup) =>
    state ? gutterIconsOn(state, group, prefs) : prefs.showGutterIcons && !prefs.gutterIconsDisabled.includes(group);
  return new Set((["inheritors", "supers"] as const).filter(on));
}

export interface MarkerDeps {
  /** Implementations of the symbols at `positions`, one list each (rejects when the server cannot answer). */
  implementations: (positions: Pos[]) => Promise<Location[][]>;
  /** Go-to `kind` of the symbols at `positions`, one list each (Rust's ↑ markers). */
  gotos?: (kind: GotoKind, positions: Pos[]) => Promise<Location[][]>;
  supers: SuperDeps;
  readFiles: (paths: readonly string[]) => Promise<Map<string, string[] | null>>;
  /**
   * Every Python class of the project and its base names (the IDE index, attached
   * dependency roots included). Some servers (basedpyright, pyrefly) answer no
   * `typeHierarchyProvider`, so ↑/↓ are computed from this graph instead.
   * Absent for languages whose servers do provide one (Java, Go, ...).
   */
  inheritance?: () => Promise<InheritanceIndex>;
  /** Whether a viewport-limited declaration is visible in the gutter. */
  visible?: (candidate: MarkerCandidate) => boolean;
  /** False once the pass is stale (an edit, a navigation): its partial answers stay out of the cache. */
  wanted?: () => boolean;
}

interface CacheEntry {
  inheritors?: LineMarker | null;
  supers?: LineMarker | null;
}

/** Results for one document text; `unsupported` remembers a server that cannot answer a group. */
export interface MarkerCache {
  entries: Map<string, CacheEntry>;
  unsupported: Set<MarkerGroup>;
  /** Go-to kinds (Rust's ↑ markers) the server cannot answer: each is remembered apart from the other. */
  unsupportedGotos: Set<GotoKind>;
  /** A request was withdrawn or failed: a save or a focus runs the pass again. */
  incomplete?: boolean;
  /** The last inheritors lookup `fillSharedMarkers` queued; never rejects. */
  filling?: Promise<void>;
}

export const emptyCache = (): MarkerCache => ({
  entries: new Map(),
  unsupported: new Set(),
  unsupportedGotos: new Set(),
});

/**
 * Asks the server about the `candidates` not in `cache` yet (only the enabled
 * `groups`) and stores the answers. Cancellation propagates; an unavailable
 * server marks its group unsupported for this cache.
 */
export async function fillMarkers(
  path: string,
  candidates: readonly MarkerCandidate[],
  groups: ReadonlySet<MarkerGroup>,
  deps: MarkerDeps,
  cache: MarkerCache,
): Promise<void> {
  const busyAtStart = anyServerBusy();
  const entry = (c: MarkerCandidate) => {
    const key = candidateKey(c);
    let e = cache.entries.get(key);
    if (!e) cache.entries.set(key, (e = {}));
    return e;
  };
  // A Python inheritance graph answers both groups even when the language server
  // has no type hierarchy: it must keep the candidates alive through the LSP
  // "unsupported" bookkeeping, or the fallback would never get to run.
  const resolver = deps.inheritance ? await deps.inheritance().catch(() => null) : null;
  if (resolver && deps.wanted?.() === false) return;
  const fallback = Boolean(resolver?.byName.size);
  const down =
    groups.has("inheritors") && (fallback || !cache.unsupported.has("inheritors"))
      ? candidates.filter(
          (c) =>
            c.inheritable &&
            (!c.viewportInheritors || deps.visible?.(c)) &&
            cache.entries.get(candidateKey(c))?.inheritors === undefined,
        )
      : [];
  const askSupers = groups.has("supers") && (fallback || !cache.unsupported.has("supers"));
  const up = askSupers
    ? candidates.filter((c) => c.overriding && c.owner && cache.entries.get(candidateKey(c))?.supers === undefined)
    : [];
  const implicit = askSupers
    ? candidates.filter((c) => c.implicit && cache.entries.get(candidateKey(c))?.supers === undefined)
    : [];
  const viaGoto = askSupers
    ? candidates.filter(
        (c) =>
          c.superGoto &&
          !cache.unsupportedGotos.has(c.superGoto.kind) &&
          cache.entries.get(candidateKey(c))?.supers === undefined,
      )
    : [];

  let implementations: Location[][] = [];
  const known = down.length ? await fromHierarchy(path, down, deps.supers) : new Map<MarkerCandidate, Location[]>();
  if (down.length) {
    const ask = down.filter((c) => !known.has(c));
    let asked: Location[][] = [];
    if (ask.length) {
      try {
        asked = await deps.implementations(ask.map((c) => ({ line: c.line, col: c.col })));
      } catch (e) {
        if (deps.wanted?.() === false) return;
        if (isCancelled(e)) throw e;
        cache.incomplete ||= !isUnavailable(e);
        // With a fallback the candidates stay: the graph may still answer them.
        if (!fallback) {
          if (isUnavailable(e)) cache.unsupported.add("inheritors");
          for (let i = down.length - 1; i >= 0; i--) if (!known.has(down[i]!)) down.splice(i, 1);
        }
      }
    }
    if (deps.wanted?.() === false) return;
    implementations = down.map((c) => withoutSelf(path, c, known.get(c) ?? asked[ask.indexOf(c)] ?? []));
  }
  // Some servers (Pyrefly) answer implementation requests with nothing while their
  // type hierarchy still knows the subtypes: use it for the ↓ markers of types.
  const subtypes = deps.supers.subtypes;
  if (subtypes) {
    await Promise.all(
      down.map(async (c, i) => {
        if (c.method || c.viewportInheritors || known.has(c) || (implementations[i]?.length ?? 0)) return;
        try {
          const found = await subtypes(path, { line: c.line, col: c.col });
          implementations[i] = found.map((s) => ({ path: s.path, range: s.selectionRange }));
        } catch (e) {
          if (isCancelled(e)) throw e;
        }
      }),
    );
  }
  const ownClasses = resolver?.byPath.get(path) ?? [];
  const classOf = (c: MarkerCandidate): ClassInheritance | undefined => {
    const at = c.method ? c.owner : c;
    if (!at) return;
    const owner = c.method ? candidates.find((k) => !k.method && k.line === at.line && k.col === at.col) : c;
    if (!owner) return;
    return ownClasses.find((cls) => cls.line === owner.line && cls.col === owner.col && cls.name === owner.name);
  };
  const subclassesOf = resolver && down.some(classOf) ? await resolver.subclassesIn(path) : null;
  if (deps.wanted?.() === false) return;
  /** The declarations a subclass overrides: the subclass itself, or its same-named method. */
  const subclassDeclarations = async (c: MarkerCandidate, owner: ClassInheritance): Promise<Location[]> => {
    const subs = subclassesOf?.get(declarationKey(owner)) ?? [];
    if (!c.method) return subs.map(classLocation);
    const bare = c.symbol.replace(/\s*[(<].*$/, "");
    const outlines = await Promise.all(
      subs.map((sub) => deps.supers.outline(sub.path).catch(() => [] as OutlineItem[])),
    );
    const targets: Location[] = [];
    subs.forEach((sub, i) => {
      const m = methodInOutline(outlines[i]!, sub, bare);
      if (m) targets.push({ path: sub.path, range: m.selection_range });
    });
    return targets;
  };
  if (subclassesOf) {
    await Promise.all(
      down.map(async (c, i) => {
        const owner = classOf(c);
        if (!owner) return;
        // Merge, never replace: a server that answers sees one root, so its list can miss
        // the subclasses living in an attached project while still being non-empty.
        implementations[i] = withoutSelf(
          path,
          c,
          mergeLocations(implementations[i] ?? [], await subclassDeclarations(c, owner)),
        );
      }),
    );
  }
  // A walk the server cancelled (ContentModified) is unknown, not empty: that candidate is asked again next pass.
  const supers = await Promise.all(
    up.map((c) =>
      superMethodTargets(path, c.owner!, c.symbol, deps.supers).catch((e) => {
        if (!isCancelled(e)) throw e;
        cache.incomplete ||= deps.wanted?.() !== false;
        return null;
      }),
    ),
  );
  if (resolver && ownClasses.length) {
    await Promise.all(
      up.map(async (c, i) => {
        const self = classOf(c);
        if (!self) return;
        const found = await superMethodsFrom(resolver, self, c.symbol, deps);
        if (!found.length) return;
        // A walk the server cancelled leaves the graph's answer; one this stale pass cancelled is asked again.
        const known = supers[i] ?? (deps.wanted?.() === false ? null : []);
        if (!known) return;
        // Same merge rule as ↓: add the graph's super methods to what the server answered.
        const extra = found
          .map((f) => f.location)
          .filter((l) => !known.some((s) => sameDeclarationLine(s.location, l)));
        const owners = [...new Set(found.map((f) => f.owner))].sort((a, b) => a.localeCompare(b));
        entry(c).supers = {
          kind: "overriding",
          line: c.line,
          col: c.col,
          method: c.method,
          name: c.name,
          targets: [...known.map((s) => s.location), ...extra],
          tooltip: tx`Overrides method in ${owners.join(", ")}`,
          chooserTitle: tx`Choose Super Method of ${c.name} (${known.length + extra.length} found)`,
        };
      }),
    );
  }
  // Go: an implementation request on a type or method answers the interfaces it satisfies.
  let satisfied: Location[][] = [];
  if (implicit.length) {
    try {
      satisfied = await deps.implementations(implicit.map((c) => ({ line: c.line, col: c.col })));
    } catch (e) {
      if (isCancelled(e)) throw e;
      if (isUnavailable(e)) cache.unsupported.add("supers");
      else cache.incomplete = true;
      implicit.length = 0;
    }
  }

  // Rust: the trait of an impl block and the trait method of an impl method, one batch per request kind.
  const gotoAnswers = new Map<MarkerCandidate, Location[]>();
  if (viaGoto.length && deps.gotos) {
    for (const kind of ["definition", "declaration"] as const) {
      const group = viaGoto.filter((c) => c.superGoto!.kind === kind);
      if (!group.length) continue;
      try {
        // One after the other: the pass shares one request id, and beginning it again cancels the first.
        // oxlint-disable-next-line no-await-in-loop -- sequential by design (shared request id)
        const found = await deps.gotos(
          kind,
          group.map((c) => ({ line: c.superGoto!.line, col: c.superGoto!.col })),
        );
        group.forEach((c, i) => gotoAnswers.set(c, found[i] ?? []));
      } catch (e) {
        if (isCancelled(e)) throw e;
        if (isUnavailable(e)) cache.unsupportedGotos.add(kind);
        else cache.incomplete = true;
      }
    }
  }

  const files = await deps.readFiles([
    ...[...gotoAnswers.values()].flat().map((l) => l.path),
    ...implementations.flat().map((l) => l.path),
    ...supers.flatMap((s) => s ?? []).map((s) => s.location.path),
    ...satisfied.flat().map((l) => l.path),
  ]);
  if (deps.wanted?.() === false) return;
  const outlines = new Map<string, Promise<OutlineItem[] | null>>();
  const outlineOf = (p: string) => {
    let o = outlines.get(p);
    if (!o) {
      o = deps.supers.outline(p).catch((e) => {
        if (isCancelled(e)) throw e;
        return null;
      });
      outlines.set(p, o);
    }
    return o;
  };
  // A Rust method's type comes from its file's outline, not from the text around it.
  const rustTypes = new Map<string, string>();
  const key = (t: Location) => `${t.path}:${t.range.start.line}:${t.range.start.col}`;
  await Promise.all(
    down.flatMap((c, i) =>
      c.method
        ? (implementations[i] ?? [])
            .filter((t) => t.path.endsWith(".rs"))
            .map(async (t) => {
              const name = rustSelfType(await outlineOf(t.path), t, files.get(t.path));
              if (name) rustTypes.set(key(t), name);
            })
        : [],
    ),
  );
  if (
    (busyAtStart || anyServerBusy()) &&
    (down.some((_, i) => !implementations[i]?.length) ||
      up.some((_, i) => !supers[i]?.length) ||
      implicit.some((_, i) => !satisfied[i]?.length) ||
      viaGoto.some((c) => !gotoAnswers.get(c)?.length))
  ) {
    cache.incomplete = true;
  }
  down.forEach(
    (c, i) =>
      (entry(c).inheritors = inheritorsMarker(c, implementations[i] ?? [], files, (t) => rustTypes.get(key(t)))),
  );
  // A candidate the graph answered already has its marker: don't null it out here.
  up.forEach((c, i) => {
    const found = supers[i];
    if (found?.length) entry(c).supers = supersMarker(c, found, files);
  });
  implicit.forEach((c, i) => (entry(c).supers = implementsMarker(c, withoutSelf(path, c, satisfied[i] ?? []), files)));
  await Promise.all(
    [...gotoAnswers].map(async ([c, found]) => {
      const targets = withoutSelf(path, c, found);
      const required = c.method && targets.length ? await anyRequired(targets, files, outlineOf) : false;
      entry(c).supers = rustSupersMarker(c, targets, files, required);
    }),
  );
}

const INHERITORS: ReadonlySet<MarkerGroup> = new Set<MarkerGroup>(["inheritors"]);
const SUPERS: ReadonlySet<MarkerGroup> = new Set<MarkerGroup>(["supers"]);

/**
 * `fillMarkers` for the passes that share a document's `cache` (the gutter's and the implementations
 * lens's): their inheritors lookups take turns, batch by batch, and each asks only what the ones before
 * left missing (all of it when they were cancelled or failed). Super methods keep nobody waiting.
 */
export async function fillSharedMarkers(
  path: string,
  candidates: readonly MarkerCandidate[],
  groups: ReadonlySet<MarkerGroup>,
  deps: MarkerDeps,
  cache: MarkerCache,
): Promise<void> {
  if (groups.has("inheritors")) {
    const previous = cache.filling;
    const lookup = (async () => {
      await previous;
      if (deps.wanted?.() !== false) await fillMarkers(path, candidates, INHERITORS, deps, cache);
    })();
    cache.filling = lookup.catch(() => {});
    await lookup;
    if (deps.wanted?.() === false) return;
  }
  if (groups.has("supers")) await fillMarkers(path, candidates, SUPERS, deps, cache);
}

/** Whether one of the trait methods at `targets` is required (declared without a body), by its trait file's outline. */
async function anyRequired(
  targets: readonly Location[],
  files: ReadonlyMap<string, string[] | null>,
  outlineOf: (path: string) => Promise<OutlineItem[] | null>,
): Promise<boolean> {
  const required = await Promise.all(
    targets.map(async (t) => rustRequired(await outlineOf(t.path), t, files.get(t.path))),
  );
  return required.some(Boolean);
}

// One entry per declaration line: the server and the graph may point at the same
// declaration with different columns (the name vs the whole statement).
const sameDeclarationLine = (a: Location, b: Location) =>
  a.path === b.path && a.range.start.line === b.range.start.line;

/** `first`, then the locations of `more` not already in it. */
function mergeLocations(first: readonly Location[], more: readonly Location[]): Location[] {
  return [...first, ...more.filter((l) => !first.some((f) => sameDeclarationLine(f, l)))];
}

/**
 * Super methods of `method` declared by a base of the class declaration `start`, walking the
 * inheritance graph's concrete declarations up to a few levels: a base resolves from the file
 * that names it, so an unrelated class of the same name never joins the walk. Empty when no
 * base declares the method.
 */
async function superMethodsFrom(
  resolver: InheritanceIndex,
  start: ClassInheritance,
  method: string,
  deps: MarkerDeps,
  depth = 3,
): Promise<{ location: Location; owner: string }[]> {
  const bare = method.replace(/\s*[(<].*$/, "");
  const key = (c: ClassInheritance) => `${c.path}:${c.line}:${c.col}`;
  const seen = new Set<string>([key(start)]);
  let level = [start];
  for (let d = 0; d < depth && level.length; d++) {
    const next: ClassInheritance[] = [];
    const found: { location: Location; owner: string }[] = [];
    const pairs = level.flatMap((cls) => cls.bases.map((base) => ({ cls, base })));
    // oxlint-disable-next-line no-await-in-loop -- levels are sequential; resolves within a level are parallel
    const resolved = await Promise.all(pairs.map(({ cls, base }) => resolver.resolve(base, cls.path)));
    const toOutline: Array<{ baseCls: ClassInheritance; base: string }> = [];
    pairs.forEach(({ base }, i) => {
      for (const baseCls of resolved[i]!) {
        if (seen.has(key(baseCls))) continue;
        seen.add(key(baseCls));
        toOutline.push({ baseCls, base });
      }
    });
    // oxlint-disable-next-line no-await-in-loop -- levels are sequential; outlines within a level are parallel
    const outlines = await Promise.all(
      toOutline.map(({ baseCls }) => deps.supers.outline(baseCls.path).catch(() => [] as OutlineItem[])),
    );
    toOutline.forEach(({ baseCls, base }, i) => {
      const m = methodInOutline(outlines[i]!, baseCls, bare);
      if (m) found.push({ location: { path: baseCls.path, range: m.selection_range }, owner: base });
      // Not declared there: keep walking that class's own bases.
      else next.push(baseCls);
    });
    if (found.length) return found;
    level = next;
  }
  return [];
}

/**
 * Overriders of a type's methods from one walk of its subtypes and their outlines, instead of one
 * implementation request per method: jdtls builds the type hierarchy again for every implementation
 * request, so a large interface kept it busy long enough to hold up navigation. Only for servers
 * whose outline names or details carry the signature (`save(T, int)`), and only while the walk
 * takes fewer requests than it replaces. A method whose name a subtype reuses with another signature
 * (`save(Order)` for a generic `save(T)`) is left to its implementation request. The type's own
 * marker lists the subtypes found.
 */
async function fromHierarchy(
  path: string,
  down: readonly MarkerCandidate[],
  supers: SuperDeps,
): Promise<Map<MarkerCandidate, Location[]>> {
  const known = new Map<MarkerCandidate, Location[]>();
  if (!supers.subtypes) return known;
  const byOwner = new Map<string, MarkerCandidate[]>();
  for (const c of down) {
    if (!c.method || c.viewportInheritors || !c.owner || !c.symbol.includes("(")) continue;
    const key = `${c.owner.line}:${c.owner.col}`;
    byOwner.set(key, [...(byOwner.get(key) ?? []), c]);
  }
  await Promise.all(
    [...byOwner.values()].map(async (methods) => {
      if (methods.length < 2) return;
      const owner = methods[0]!.owner!;
      const subtypes = await allSubtypes(path, owner, supers, methods.length - 1);
      if (!subtypes || (!subtypes.length && anyServerBusy())) return;
      const type = down.find((c) => !c.method && c.line === owner.line && c.col === owner.col);
      if (type)
        known.set(
          type,
          subtypes.map((s) => ({ path: s.path, range: s.selectionRange })),
        );
      for (const m of methods) {
        const targets: Location[] = [];
        let unsure = false;
        for (const s of subtypes) {
          // oxlint-disable-next-line no-await-in-loop -- stop at the first subtype whose overrides are uncertain
          const outline = await supers.outline(s.path).catch((e) => {
            if (isCancelled(e)) throw e;
            return null;
          });
          const found = outline && overridersInType(outline, s, m.symbol);
          if (!found) {
            unsure = true;
            break;
          }
          for (const o of found) targets.push({ path: s.path, range: o.selection_range });
        }
        if (!unsure) known.set(m, targets);
      }
    }),
  );
  return known;
}

/** Every subtype of the type at `pos`, or null when the walk would take more than `budget` requests or fails. */
async function allSubtypes(path: string, pos: Pos, supers: SuperDeps, budget: number): Promise<HierarchyItem[] | null> {
  const all: HierarchyItem[] = [];
  const seen = new Set<string>();
  let level = [{ path, pos }];
  let asked = 0;
  while (level.length) {
    const next: Array<{ path: string; pos: Pos }> = [];
    for (const t of level) {
      if (++asked > budget) return null;
      let found: HierarchyItem[];
      try {
        // oxlint-disable-next-line no-await-in-loop -- budgeted walk: stop on the request budget or cancellation
        found = await supers.subtypes!(t.path, t.pos);
      } catch (e) {
        if (isCancelled(e)) throw e;
        return null;
      }
      for (const s of found) {
        const key = `${s.path}:${s.selectionRange.start.line}:${s.selectionRange.start.col}`;
        if (seen.has(key)) continue;
        seen.add(key);
        all.push(s);
        next.push({ path: s.path, pos: s.selectionRange.start });
      }
    }
    level = next;
  }
  return all;
}

/** Markers known for `candidates`, in document order (↓ before ↑ on a line). */
export function cachedMarkers(
  candidates: readonly MarkerCandidate[],
  groups: ReadonlySet<MarkerGroup>,
  cache: MarkerCache,
): LineMarker[] {
  const out: LineMarker[] = [];
  for (const c of candidates) {
    const e = cache.entries.get(candidateKey(c));
    if (!e) continue;
    if (groups.has("inheritors") && e.inheritors) out.push(e.inheritors);
    if (groups.has("supers") && e.supers) out.push(e.supers);
  }
  return out;
}

/**
 * A dependency's implementation (Java) starts at `0:0` of the class file: the server resolves
 * the method's declaration when the marker is opened, not for every marker in the gutter.
 */
async function markerTargets(marker: LineMarker, doc: DocId | null): Promise<Location[]> {
  if (
    doc === null ||
    doc < 0 ||
    !marker.method ||
    (marker.kind !== "implemented" && marker.kind !== "overridden") ||
    !marker.targets.some((t) => t.range.start.line === 0 && t.uri?.startsWith("jdt:"))
  )
    return marker.targets;
  const request = nextRequestId();
  try {
    return await lspRequest(() =>
      commands.lspImplementationLocations(request, doc, { line: marker.line, col: marker.col }, marker.targets),
    );
  } catch {
    return marker.targets;
  }
}

/** Resolves each declaration's targets before opening the shared chooser. */
export async function openMarkerTargets(
  markers: readonly [LineMarker, ...LineMarker[]],
  anchor: { x: number; y: number },
  doc: DocId | null = null,
  isCurrent?: () => boolean,
) {
  const [first] = markers;
  const merged = markers.length > 1;
  let targets: DeclarationTarget[] = (
    await Promise.all(
      markers.map(async (marker) => {
        const locations = await markerTargets(marker, doc);
        // Generated methods can share a source location. Keep their names visible in the chooser.
        return merged && marker.method ? locations.map((target) => ({ ...target, name: marker.name })) : locations;
      }),
    )
  ).flat();
  if (merged) {
    const seen = new Set<string>();
    targets = targets.filter(({ path, range, name }) => {
      const key = JSON.stringify([path, range.start.line, range.start.col, name]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  await openTargets(
    targets,
    anchor,
    merged ? tx`Choose Inheritance Target (${targets.length} found)` : first.chooserTitle,
    [...new Set(markers.map((m) => m.name))].join(", "),
    { isCurrent, targetKind: merged ? "inheritance" : markerTargetKind(first) },
  );
}

function markerTargetKind(marker: LineMarker) {
  if (marker.kind === "implemented") return "implementation";
  if (marker.kind === "overridden") return marker.method ? "overridingMethod" : "subclass";
  return marker.method ? "superMethod" : "implementedInterface";
}

/** A gutter marker's click: one target navigates, several open the chooser titled `title`. */
export async function openTargets(
  targets: readonly DeclarationTarget[],
  anchor: { x: number; y: number },
  title: string,
  symbol: string,
  {
    targetKind,
    items = locationItems,
    note,
    isCurrent,
  }: {
    targetKind: string;
    items?: (targets: readonly DeclarationTarget[]) => Promise<ListPopupItem[]>;
    note?: string;
    isCurrent?: () => boolean;
  },
) {
  if (isCurrent && !isCurrent()) return;
  if (targets.length === 1) {
    await navigateTo(targets[0]!);
    return;
  }
  const rows = await items(targets);
  if (isCurrent && !isCurrent()) return;
  openPopup({ kind: "list", anchor, title, targetKind, items: rows, pin: pinToFind(symbol, targets, note) });
}

// ---------------------------------------------------------------------------
// CodeMirror

interface PlacedMarker {
  marker: LineMarker;
  /** Line start offset in the current state. */
  pos: number;
}

const setMarkers = StateEffect.define<PlacedMarker[]>();

const markersField = StateField.define<PlacedMarker[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setMarkers)) return e.value;
    if (!tr.docChanged || !value.length) return value;
    return value.map((m) => ({ ...m, pos: mapLineStart(tr, m.pos) }));
  },
});

function place(doc: Text, markers: readonly LineMarker[]): PlacedMarker[] {
  return markers.filter((m) => m.line < doc.lines).map((marker) => ({ marker, pos: doc.line(marker.line + 1).from }));
}

const sameMarkers = (a: readonly PlacedMarker[], b: readonly PlacedMarker[]) =>
  a.length === b.length && a.every((m, i) => m.pos === b[i]!.pos && m.marker === b[i]!.marker);

class InheritanceMarker extends GutterMarker {
  readonly kind: LineMarker["kind"];
  readonly tooltip: string;

  constructor(readonly markers: readonly [LineMarker, ...LineMarker[]]) {
    super();
    const [first] = markers;
    this.kind = first.kind;
    this.tooltip =
      markers.length === 1 ? first.tooltip : [...new Set(markers.map((m) => `${m.name} — ${m.tooltip}`))].join("\n");
  }

  override eq(other: GutterMarker): boolean {
    return other instanceof InheritanceMarker && other.kind === this.kind && other.tooltip === this.tooltip;
  }

  override toDOM(): Node {
    const el = document.createElement("div");
    el.className = `${styles.marker} cm-openidea-lineMarker-${this.kind}`;
    el.dataset.kind = this.kind;
    el.title = this.tooltip;
    el.setAttribute("role", "button");
    el.setAttribute("aria-label", this.tooltip);
    el.innerHTML = gutterIconMarkup(MARKER_ICONS[this.kind]) ?? "";
    return el;
  }
}

const gutterMarkers = new WeakMap<readonly PlacedMarker[], RangeSet<InheritanceMarker>>();

function markerSet(placed: readonly PlacedMarker[]): RangeSet<InheritanceMarker> {
  let set = gutterMarkers.get(placed);
  if (!set) {
    const groups = new Map<string, { pos: number; markers: [LineMarker, ...LineMarker[]] }>();
    for (const { pos, marker } of placed) {
      const key = `${pos}:${marker.kind}`;
      const group = groups.get(key);
      if (group) group.markers.push(marker);
      else groups.set(key, { pos, markers: [marker] });
    }
    set = RangeSet.of(
      [...groups.values()].map(({ pos, markers }) => new InheritanceMarker(markers).range(pos)),
      true,
    );
    gutterMarkers.set(placed, set);
  }
  return set;
}

/**
 * The declarations one pass asks about, in batches: those in and near the viewport first, then the
 * rest of the file nearest first, so markers are ready before scrolling to them.
 */
export function markerBatches(
  candidates: readonly MarkerCandidate[],
  firstVisible: number,
  lastVisible: number,
): MarkerCandidate[][] {
  const first = firstVisible - MARGIN_LINES;
  const last = lastVisible + MARGIN_LINES;
  const distance = (c: MarkerCandidate) => (c.line < first ? first - c.line : c.line > last ? c.line - last : 0);
  const ordered = [...candidates].sort((a, b) => distance(a) - distance(b));
  const batches: MarkerCandidate[][] = [];
  for (let i = 0; i < ordered.length; i += BATCH_SIZE) batches.push(ordered.slice(i, i + BATCH_SIZE));
  return batches;
}

/** Candidates one pass asks right away: a Rust ↑ lookup costs a request each, so only those near the viewport. */
export function eagerCandidates(
  candidates: readonly MarkerCandidate[],
  firstVisible: number,
  lastVisible: number,
): MarkerCandidate[] {
  const first = firstVisible - MARGIN_LINES;
  const last = lastVisible + MARGIN_LINES;
  return candidates.filter((c) => !c.superGoto || (c.line >= first && c.line <= last));
}

/** CodeMirror renders extra lines around the scroller. Query only the visible library methods. */
function visibleDeclarations(view: EditorView): MarkerDeps["visible"] {
  const { scrollDOM, visibleRanges } = view;
  const height = scrollDOM.clientHeight;
  if (!height) return undefined;
  const top = scrollDOM.getBoundingClientRect().top + scrollDOM.clientTop - view.documentTop;
  const from = view.lineBlockAtHeight(top).from;
  const to = view.lineBlockAtHeight(top + height - 1).to;
  const text = view.state.doc;
  return ({ line, col }) => {
    if (line >= text.lines) return false;
    const pos = text.line(line + 1).from + col;
    return from <= pos && pos <= to && visibleRanges.some((range) => range.from <= pos && pos < range.to);
  };
}

class MarkersPlugin {
  private refresh = debounce(() => void this.run(), DEBOUNCE_MS);
  private generation = 0;
  private skipped = false;
  private watchLibraryViewport = false;
  /** A pass was cancelled or held back by a navigation: run again once it is done. */
  private yielded = false;
  private request: RequestId | null = null;
  /** The pass's type hierarchy requests: each has its own id, as one id begun twice cancels the first. */
  private hierarchyRequests = new Set<RequestId>();
  private offSettings: () => void;

  constructor(readonly view: EditorView) {
    live.add(this);
    watchChanges();
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    this.refresh();
    this.offSettings = useProject.subscribe((s, prev) => {
      if (s.settings !== prev.settings) this.refresh();
    });
  }

  refreshSoon() {
    this.refresh();
  }

  yieldToNavigation() {
    if (this.request === null) return;
    this.generation++;
    this.cancelRequest();
    this.yielded = true;
  }

  resumeAfterNavigation() {
    if (!this.yielded) return;
    this.yielded = false;
    this.refresh();
  }

  private onScroll = () => {
    if (!this.watchLibraryViewport) return;
    this.generation++;
    this.cancelRequest();
    this.refresh();
  };

  update(u: ViewUpdate) {
    if (u.docChanged) {
      // Other documents' markers may depend on this one.
      changes++;
      const ctx = docOf(u.view);
      if (ctx?.language === "python") invalidatePythonImports(ctx.path, u.startState.doc, u.state.doc);
      // A running pass stops before its next request instead of waiting for the debounce.
      this.generation++;
      this.cancelRequest();
      this.refresh();
    } else if (this.watchLibraryViewport && (u.viewportChanged || u.geometryChanged)) this.onScroll();
    else if (u.viewportChanged || (this.skipped && shownAgain(u))) this.refresh();
    // A local Gutter Icons override can enable requests the global setting suppresses.
    else if (u.startState.field(localAppearanceField, false) !== u.state.field(localAppearanceField, false))
      this.refresh();
    // Other files may have changed meanwhile (a new implementation).
    else if (u.focusChanged && u.view.hasFocus && viewStale(u.view)) this.refresh();
  }

  private cancelRequest() {
    for (const id of this.hierarchyRequests) void commands.cancelRequest(id).catch(() => {});
    this.hierarchyRequests.clear();
    if (this.request === null) return;
    void commands.cancelRequest(this.request).catch(() => {});
    this.request = null;
  }

  private show(placed: PlacedMarker[]) {
    if (!sameMarkers(this.view.state.field(markersField), placed))
      this.view.dispatch({ effects: setMarkers.of(placed) });
  }

  private async run() {
    const view = this.view;
    this.skipped = !view.dom.isConnected;
    if (this.skipped) return;
    const ctx = docOf(view);
    if (!ctx) return;
    if (inForeground()) {
      this.yielded = true;
      return;
    }
    const gen = ++this.generation;
    this.cancelRequest();
    const groups = enabledGroups(editorPrefs(), view.state);
    if (!groups.size || gutterBackoff.active(ctx.doc)) {
      this.watchLibraryViewport = false;
      if (!groups.size) this.show([]);
      return;
    }
    const text = view.state.doc;
    const stale = () => gen !== this.generation || view.state.doc !== text;
    const entry = markersOf(ctx.path, text);
    try {
      const { candidates, items } = await outlinedMarkers(ctx, text, entry, stale);
      if (stale()) return;
      this.watchLibraryViewport = groups.has("inheritors") && candidates.some((c) => c.viewportInheritors);
      const visible = this.watchLibraryViewport ? visibleDeclarations(view) : undefined;
      const { from, to } = view.viewport;
      const [first, last] = [text.lineAt(from).number - 1, text.lineAt(to).number - 1];
      const batches = markerBatches(eagerCandidates(candidates, first, last), first, last);
      if (!batches.length) this.show(place(text, cachedMarkers(candidates, groups, entry.cache)));
      for (const batch of batches) {
        const request = (this.request = nextRequestId());
        // oxlint-disable-next-line no-await-in-loop -- batches are ordered; cancellation, staleness and UI updates follow each
        await fillSharedMarkers(
          ctx.path,
          batch,
          groups,
          { ...markerDeps(ctx, items, request, entry.cache, () => !stale(), this.hierarchyRequests), visible },
          entry.cache,
        );
        if (this.request === request) this.request = null;
        if (stale()) return;
        this.show(place(text, cachedMarkers(candidates, groups, entry.cache)));
        // Hidden meanwhile (tab switch): resume when shown again.
        if ((this.skipped = !view.dom.isConnected)) return;
      }
    } catch (e) {
      if (stale()) return;
      entry.cache.incomplete = true;
      if (isUnavailable(e)) gutterBackoff.mark(ctx.doc);
      else if (!isCancelled(e)) console.debug("[lineMarkers]", e);
    }
  }

  destroy() {
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.refresh.cancel();
    this.cancelRequest();
    this.offSettings();
    this.generation++;
    const ctx = docOf(this.view);
    if (ctx?.language === "python") invalidatePythonImports(ctx.path);
    live.delete(this);
  }
}

/**
 * Library symbols are referenced everywhere, so an inheritor search walks the whole
 * project and its dependencies (jdtls builds a full type hierarchy). A JDK interface
 * such as `java.util.function.Function` then keeps the status bar at "Creating type
 * hierarchy" and times out. Keep super-method markers, but ask for no inheritors.
 * An indexing server can answer for types and for methods in the visible gutter.
 */
export function libraryCandidates(
  candidates: readonly MarkerCandidate[],
  indexed = false,
  indexedMethods = indexed,
): MarkerCandidate[] {
  return candidates.map((c) => ({
    ...c,
    inheritable: c.inheritable && (c.method ? indexedMethods : indexed),
    viewportInheritors: indexedMethods && c.method && c.inheritable,
    implicit: false,
    superGoto: undefined,
  }));
}

/**
 * jdtls's library classes: it answers the visible declarations in one request, from the project
 * and its dependencies without the JDK. Its type hierarchy requests search the JDK too.
 */
export function jdtLibraryCandidates(candidates: readonly MarkerCandidate[]): MarkerCandidate[] {
  return libraryCandidates(candidates, true).map((c) => ({ ...c, viewportInheritors: c.inheritable }));
}

/** Whether `path` is a library file java-analyzer materialized: it finds inheritors in its index, unlike jdtls. */
async function indexedLibrarySource(path: string): Promise<boolean> {
  try {
    return (await requestLibrarySourceOrigin(path)) !== null;
  } catch {
    return false;
  }
}

/** A cached library source can outlive the server that materialized it. */
async function usesJavaAnalyzer(doc: DocId): Promise<boolean> {
  try {
    const [ids, servers] = await Promise.all([
      lspRequest(() => commands.lspDocumentServers(doc)),
      lspRequest(commands.lspServers),
    ]);
    return (
      ids.length > 0 && ids.every((id) => servers.some((s) => s.id === id && (s.label ?? s.name) === "java-analyzer"))
    );
  } catch {
    return false;
  }
}

/** LSP access for one pass: this document's outline as known, others' opened on demand, each asked once. */
export function markerDeps(
  ctx: EditorDocContext,
  items: OutlineItem[],
  request: RequestId,
  cache: MarkerCache,
  wanted?: () => boolean,
  hierarchyRequests = new Set<RequestId>(),
): MarkerDeps {
  const supertypes = new Map<string, Promise<HierarchyItem[]>>();
  const subtypes = new Map<string, Promise<HierarchyItem[]>>();
  const outlines = new Map<string, Promise<OutlineItem[]>>([[ctx.path, Promise.resolve(items)]]);
  const hierarchy = (doc: number, pos: Pos, direction: "incoming" | "outgoing") => {
    const id = nextRequestId();
    hierarchyRequests.add(id);
    return lspRequest(() => commands.lspTypeHierarchy(id, doc, pos, direction), wanted).finally(() =>
      hierarchyRequests.delete(id),
    );
  };
  return {
    implementations: (positions) => lspRequest(() => commands.lspImplementations(request, ctx.doc, positions), wanted),
    // rust-analyzer answers no type hierarchy: ↑ markers ask where a trait / trait method is declared.
    gotos:
      ctx.language === "rust"
        ? (kind, positions) => lspRequest(() => commands.lspGotos(request, ctx.doc, kind, positions), wanted)
        : undefined,
    supers: {
      supertypes: (path, pos) => {
        const key = `${path}:${pos.line}:${pos.col}`;
        let p = supertypes.get(key);
        if (!p) {
          p =
            path === ctx.path
              ? hierarchy(ctx.doc, pos, "incoming").catch((e) => {
                  // No type hierarchy for this file: no ↑ markers until the server changes.
                  if (isUnavailable(e)) cache.unsupported.add("supers");
                  throw e;
                })
              : askClosedFile(`supertypes:${key}`, path, () =>
                  withDocument(path, (doc) => hierarchy(doc, pos, "incoming")),
                );
          supertypes.set(key, p);
        }
        return p;
      },
      subtypes: (path, pos) => {
        const key = `${path}:${pos.line}:${pos.col}`;
        let p = subtypes.get(key);
        if (!p) {
          p =
            path === ctx.path
              ? hierarchy(ctx.doc, pos, "outgoing")
              : withDocument(path, (doc) => hierarchy(doc, pos, "outgoing"));
          subtypes.set(key, p);
        }
        return p;
      },
      outline: (path) => {
        let p = outlines.get(path);
        if (!p)
          outlines.set(
            path,
            (p = askClosedFile(`outline:${path}`, path, () =>
              ctx.language === "python" && isPythonPath(path) && !editorsFor(path).length
                ? lspRequest(() => commands.docPythonOutlineAt(path), wanted)
                : withDocument(path, (doc) => lspRequest(() => commands.docOutline(doc), wanted)),
            )),
          );
        return p;
      },
    },
    readFiles: readManyFileLines,
    // Python servers answer no type hierarchy (basedpyright, pyrefly): the IDE's
    // own index knows every `class X(Base)` of the project, attached roots included.
    inheritance: ctx.language === "python" ? () => projectPythonIndex().then(({ index }) => index) : undefined,
    wanted,
  };
}

function markerAt(view: EditorView, lineFrom: number, kind: string | undefined): InheritanceMarker | undefined {
  let match: InheritanceMarker | undefined;
  markerSet(view.state.field(markersField)).between(lineFrom, lineFrom, (pos, _to, marker) => {
    if (pos !== lineFrom || marker.kind !== kind) return;
    match = marker;
    return false;
  });
  return match;
}

/** Upper bound (UTF-16 code units) scanned up front to reserve an inheritance icon slot. */
const MAX_RESERVE_SCAN = 100_000;
const SCRIPT_BLOCK = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
const SCRIPT_MARKUP_LANGUAGES = new Set(["vue", "svelte", "astro"]);
const JS_TS_LANGUAGES = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);
const OOP_LANGUAGES = new Set([
  "java",
  "kotlin",
  "scala",
  "groovy",
  "csharp",
  "dart",
  "php",
  "swift",
  "cpp",
  "objective-c",
  "objective-cpp",
  "ruby",
]);

const JS_TS_DECL =
  /^[ \t]*(?:export[ \t]+)?(?:default[ \t]+)?(?:declare[ \t]+)?(?:abstract[ \t]+)?(?:class|interface)[ \t]+[$_\p{L}]/mu;
const OOP_DECL =
  /^[ \t]*(?:(?:public|private|protected|internal|abstract|final|sealed|open|static|partial|export|readonly|data|value|case|override|extern|unsafe|new|virtual)[ \t]+)*(?:class|interface|trait|enum|struct|record|object|protocol)[ \t]+[$_\p{L}]/mu;
const PYTHON_DECL = /^[ \t]*class[ \t]+[_\p{L}]/mu;
const RUST_DECL = /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:unsafe[ \t]+)?(?:trait[ \t]+[_\p{L}]|impl\b[^\n]*\bfor\b)/mu;
const GO_DECL = /^[ \t]*(?:type[ \t]+[_\p{L}][_\p{L}\p{N}]*[ \t]+(?:interface|struct)\b|func[ \t]*\()/mu;

const reserveCache = new WeakMap<Text, Map<string, boolean>>();

/**
 * Cheap syntactic gate for whether `doc` in `language` contains a declaration that can receive
 * an inheritance gutter icon (`↓` / `↑`), so `iconArea` reserves one icon slot on first paint
 * instead of shifting code right when the language server (e.g. `vtsls`) finishes initializing (#10012).
 */
export function hasInheritableDeclaration(doc: Text, language: string): boolean {
  let byLang = reserveCache.get(doc);
  const cached = byLang?.get(language);
  if (cached !== undefined) return cached;

  let found = false;
  const sample = () => doc.sliceString(0, Math.min(doc.length, MAX_RESERVE_SCAN));
  if (SCRIPT_MARKUP_LANGUAGES.has(language)) {
    const text = sample();
    SCRIPT_BLOCK.lastIndex = 0;
    for (let m = SCRIPT_BLOCK.exec(text); m; m = SCRIPT_BLOCK.exec(text)) {
      if (JS_TS_DECL.test(m[1]!)) {
        found = true;
        break;
      }
    }
  } else if (JS_TS_LANGUAGES.has(language)) {
    found = JS_TS_DECL.test(sample());
  } else if (OOP_LANGUAGES.has(language)) {
    found = OOP_DECL.test(sample());
  } else if (language === "python") {
    found = PYTHON_DECL.test(sample());
  } else if (language === "rust") {
    found = RUST_DECL.test(sample());
  } else if (language === "go") {
    found = GO_DECL.test(sample());
  }

  if (!byLang) {
    byLang = new Map();
    reserveCache.set(doc, byLang);
  }
  byLang.set(language, found);
  return found;
}

export function implementationGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0) return [];
  return [
    markersField,
    ViewPlugin.fromClass(MarkersPlugin),
    // In the shared icon area, beside run icons and the rendered-doc toggle.
    iconAreaSource.of({
      order: 50,
      markers: (view) => (gutterIconsOn(view.state) ? markerSet(view.state.field(markersField)) : RangeSet.empty),
      reserve: (state) =>
        enabledGroups(editorPrefs(), state).size > 0 && hasInheritableDeclaration(state.doc, ctx.language),
      mousedown: (view, block, e) => {
        if (e.button !== 0) return false;
        const target = e.target instanceof Element ? e.target.closest<HTMLElement>(`.${styles.marker}`) : null;
        if (!target) return false;
        const marker = markerAt(view, block.from, target.dataset.kind);
        if (!marker) return false;
        e.preventDefault();
        const rect = target.getBoundingClientRect();
        // A later go-to gesture (another icon, Go to Declaration) drops this one's chooser.
        const superseded = startGesture(view);
        void openMarkerTargets(marker.markers, { x: rect.left, y: rect.bottom + 2 }, ctx.doc, () => !superseded());
        return true;
      },
    }),
  ];
}
