/**
 * "N usages" code lenses above declarations (IDEA's usages inlay). Cheap by
 * construction: only declarations in (and near) the viewport are counted, one
 * debounced pass after edits / scrolling, results cached per document text
 * and symbol until the project's documents change, and at most a few reference
 * requests in flight. Dart is the exception: inherited Flutter lifecycle methods
 * (`@override build`, `initState`, …) resolve to the framework and a single
 * isolate cannot cancel `textDocument/references` promptly, so those methods are
 * skipped and remaining Dart counts run one at a time, never overlapping a
 * request that has not finished. Counts run the same references query the Find Usages
 * panel runs (including the plugin indexers' anchors), scoped to what the
 * server analyses: opening candidate files or the libraries for every count
 * would trigger expensive server analysis, so only an explicit Find Usages
 * widens the server's scope, and a widened search can find more. Library
 * sources get no counts (`isLibrarySource`). Beside each count, the declaration's last author from VCS blame (`authorLens`).
 */
import { Channel } from "@tauri-apps/api/core";
import {
  EditorSelection,
  MapMode,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Text,
} from "@codemirror/state";
import { language, syntaxTree } from "@codemirror/language";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { codeLenses, isLibrarySource, onEditorEvent, shownAgain, type CodeLens } from "@/editor/api";
import { onNavigationProvidersChanged } from "@/editor/navigationProviders";
import { executeAction } from "@/platform/actions";
import {
  commands,
  nextRequestId,
  onIdeEvent,
  type BlameLine,
  type OutlineItem,
  type Pos,
  type RequestId,
  type SymbolKind,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { docOf, isUnavailable, lspDoc, lspRequest } from "./lsp";
import { dedupeLocations } from "./navigation";
import { overriddenMethods, overriddenReferences, type OutlineCache } from "./overriddenReferences";
import { posToOffset } from "./positions";
import { featureBackoff, onLspRefresh, onServerSettled } from "./availability";
import { inForeground, onForeground } from "./foreground";
import { editorPrefs } from "@/platform/editorSettings";
import { authorLabel, authorSummary, authorTooltip, blameFor, cachedBlameFor, onBlameInvalidated } from "./authorLens";
import { tx, useI18n } from "@/platform/i18n";
import { languageInfo, languagesForPath } from "@/editor/core/cm/languages";
import { overrideKey, userFileType, validateFileTypeOverrides, validateFileTypes } from "@/platform/fileTypes";

const LENS_KINDS = new Set<SymbolKind>([
  "class",
  "interface",
  "struct",
  "enum",
  "trait",
  "function",
  "method",
  "constructor",
  "typeAlias",
  "macro",
]);

const MAX_PER_PASS = 40;
const CONCURRENCY = 4;
/** The Dart analyzer is a single isolate; overlapping references stall completion. */
const DART_CONCURRENCY = 1;
/** Lines above/below the viewport that are counted first, so scrolling feels instant. */
const MARGIN_LINES = 40;
/** Delay before the first pass on open, or after settings / blame / server refreshes. */
const INITIAL_DELAY_MS = 50;
/** Delay before counting declarations scrolled into view. */
const SCROLL_DELAY_MS = 100;
/** Minimum delay after an edit or a change in another file before recounting. */
const EDIT_DELAY_MS = 900;
/** Delay before retrying a count that came back incomplete while the server was indexing. */
const RETRY_DELAY_MS = 960;
/** The longest an edit puts off the next pass, however long this editor's passes take. */
const MAX_EDIT_DELAY_MS = 10_000;
const MAX_CACHED_DOCS = 32;
/**
 * Passes that ask again for a count that came back incomplete. Servers call an empty answer
 * incomplete while any of their progress runs, and jdtls reports progress for a few
 * milliseconds around many requests without settling afterwards.
 */
const INCOMPLETE_RETRIES = 3;
const usagesBackoff = featureBackoff();

/**
 * Whether a change on disk can alter a reference count: some changed path is a file a language
 * server analyses. A path no language claims counts too when it has no extension (a folder, or a
 * script told by its first line), and so does any path while the languages are not loaded: a
 * missed recount leaves a stale number, an extra one only repeats a pass.
 */
function touchesSource(e: { created: string[]; modified: string[]; removed: string[] }): boolean {
  const { settings, project } = useProject.getState();
  const assoc = validateFileTypes(settings?.files?.fileTypes);
  const overrides = validateFileTypeOverrides(settings?.files?.fileTypeOverrides);
  const root = project?.root ?? null;
  const served = (l: { languageServers?: string[] }) => !!l.languageServers?.length;
  const isSource = (path: string) => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const assigned = overrides[overrideKey(path, root)] ?? userFileType(assoc, name);
    if (assigned) {
      const info = languageInfo(assigned);
      return !info || served(info);
    }
    const languages = languagesForPath(path);
    if (!languages) return true;
    return languages.length ? languages.some(served) : name.lastIndexOf(".") <= 0;
  };
  return e.created.some(isSource) || e.modified.some(isSource) || e.removed.some(isSource);
}

export interface LensTarget {
  name: string;
  /** 0-based line / UTF-16 col of the identifier. */
  line: number;
  col: number;
  /** 0-based lines of the whole declaration. */
  startLine: number;
  endLine: number;
  /** Whether VCS Code Author (`authorLens`) applies here (types and callables, not member fields). */
  author?: boolean;
}

const TYPE_CONTAINER_KINDS = new Set<SymbolKind>(["class", "interface", "struct", "enum", "trait"]);
const MEMBER_LENS_KINDS = new Set<SymbolKind>(["field", "property", "constant", "enumMember"]);
/** Languages whose fields, constants and properties get a usages lens, not only types and callables. */
const MEMBER_LENS_LANGUAGES = new Set(["java", "kotlin"]);

/** Servers name callbacks and anonymous functions (`<function>`, `map() callback`); they have no usages. */
const anonymous = (name: string) => /^<.*>$/.test(name) || / callback$/.test(name);

/**
 * Intelephense names a closure or arrow function `Closure`, placed at its `fn` / `function` keyword,
 * and an anonymous class `class`. A function declared as `Closure` is placed at that name.
 */
function anonymousPhp({ name, kind, selection_range }: OutlineItem, text: Text): boolean {
  if (kind === "class") return name === "class";
  if (kind !== "function" || name !== "Closure") return false;
  const from = posToOffset(text, selection_range.start);
  return text.sliceString(from, from + name.length) !== name;
}

/** Declarations worth a usages lens, in document order. Exported for tests. */
export function lensTargets(items: readonly OutlineItem[], language: string, text: Text): LensTarget[] {
  const php = language === "php" || language === "blade";
  const allowMembers = MEMBER_LENS_LANGUAGES.has(language);
  const out: LensTarget[] = [];
  const walk = (list: readonly OutlineItem[], parentKind: SymbolKind | null) => {
    for (const it of list) {
      const primary = LENS_KINDS.has(it.kind);
      const member =
        !primary &&
        allowMembers &&
        parentKind !== null &&
        TYPE_CONTAINER_KINDS.has(parentKind) &&
        MEMBER_LENS_KINDS.has(it.kind);
      const skipAnon = anonymous(it.name) || (php && anonymousPhp(it, text));
      if ((primary || member) && !skipAnon)
        out.push({
          name: it.name,
          line: it.selection_range.start.line,
          // A CSS selector (`.button`): the name past `.` / `#`, where CSS Modules Kit maps the class.
          col: it.selection_range.start.col + (/^[.#][\w-]/.test(it.name) ? 1 : 0),
          startLine: it.range.start.line,
          endLine: it.range.end.line,
          author: primary,
        });
      if (it.children.length) walk(it.children, skipAnon ? null : it.kind);
    }
  };
  walk(items, null);
  const seen = new Set<number>();
  return out
    .sort((a, b) => a.line - b.line || a.col - b.col)
    .filter((t) => (seen.has(t.line) ? false : (seen.add(t.line), true)));
}

export function usagesLabel(n: number): string {
  if (n === 0) return tx("no usages");
  return n === 1 ? tx("1 usage") : tx`${n} usages`;
}

/** Go invokes package main's func main() without a source-level reference. */
function isGoEntryPoint(state: EditorState, offset: number): boolean {
  const tree = syntaxTree(state);
  const pkg = tree.topNode.getChild("PackageClause")?.getChild("DefName");
  if (!pkg || state.sliceDoc(pkg.from, pkg.to) !== "main") return false;
  const fn = tree.resolveInner(offset, 1).parent;
  if (fn?.name !== "FunctionDecl" || fn.getChild("TypeParams")) return false;
  const params = fn.getChild("Parameters");
  if (!params || params.getChild("Parameter")) return false;
  let next = params.nextSibling;
  while (next?.name === "BlockComment") next = next.nextSibling;
  return next?.name === "Block";
}

/**
 * Flutter / Dart `@override` lifecycle and Object methods. A references query
 * for any of them walks the framework (and the project) from the superclass.
 */
const DART_INHERITED_LIFECYCLE = new Set([
  "build",
  "createState",
  "initState",
  "dispose",
  "didUpdateWidget",
  "didChangeDependencies",
  "deactivate",
  "activate",
  "reassemble",
  "toString",
  "hashCode",
  "==",
]);

/** Outline names for `operator ==` (`==`, `operator ==`). */
function dartMethodName(name: string): string {
  return name.replace(/^operator\s+/, "").trim();
}

/**
 * Whether Code Vision should skip a usages query for this declaration: a Dart
 * method whose name is a framework lifecycle / Object member, with `@override`
 * on or just above the name. Exported for tests.
 */
export function skipInheritedLifecycleUsages(language: string, name: string, text: Text, line: number): boolean {
  if (language !== "dart") return false;
  if (!DART_INHERITED_LIFECYCLE.has(dartMethodName(name))) return false;
  const from = Math.max(1, line + 1 - 4);
  const to = Math.min(text.lines, line + 1);
  for (let n = from; n <= to; n++) {
    if (/@override\b/.test(text.line(n).text)) return true;
  }
  return false;
}

const usagesEnabled = () => editorPrefs().inlay.codeVision && editorPrefs().inlay.codeVisionUsages;

/**
 * Per language (CodeMirror's name), the syntax nodes of declarations that get a usages lens, and the
 * bodies holding none worth one (a local class is no outline target). IDEA's Code Vision collects
 * its placeholders from the syntax tree the same way, before any count runs.
 */
const PLACEHOLDER_SYNTAX: Record<
  string,
  { declarations: ReadonlySet<string>; members: ReadonlySet<string>; bodies: ReadonlySet<string> }
> = {
  java: {
    declarations: new Set([
      "ClassDeclaration",
      "InterfaceDeclaration",
      "EnumDeclaration",
      "RecordDeclaration",
      "AnnotationTypeDeclaration",
      "MethodDeclaration",
      "ConstructorDeclaration",
      "CompactConstructorDeclaration",
    ]),
    members: new Set(["FieldDeclaration", "ConstantDeclaration", "EnumConstant", "RecordComponent"]),
    bodies: new Set(["Block", "ConstructorBody", "ObjectCreationExpression"]),
  },
};

/**
 * Placeholders for the Code Vision rows of the declarations the syntax tree has parsed so far, at
 * their names, so the rows are held from the editor's first frame. Exported for tests.
 */
export function placeholderLenses(state: EditorState, kind: CodeLens["kind"] = "usages"): CodeLens[] {
  const syntax = placeholderSyntax(state);
  if (!syntax) return [];
  const includeMembers = kind === "usages";
  const title = usagesLabel(0);
  const out: CodeLens[] = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (syntax.bodies.has(node.name)) return false;
      const isMember = includeMembers && syntax.members.has(node.name);
      if (!isMember && !syntax.declarations.has(node.name)) return;
      const name =
        node.node.getChild("Definition") ??
        node.node.getChild("Identifier") ??
        node.node.getChild("VariableDeclarator")?.getChild("Definition");
      if (name) out.push({ pos: name.from, title, order: 10, kind, placeholder: true });
      if (isMember) return false;
    },
  });
  return out;
}

const placeholderSyntax = (state: EditorState) => PLACEHOLDER_SYNTAX[state.facet(language)?.name ?? ""];

/**
 * Which top-positioned Code Vision kind needs rows held above declarations before its pass finishes:
 * `usages` when shown above declarations, else `author` when shown above declarations (e.g. when
 * `usages` is placed at the end of the line). Null when no per-declaration top row will come.
 */
function placeholderHoldKind(state: EditorState): CodeLens["kind"] | null {
  const doc = state.facet(lspDoc);
  if (!doc || !languageInfo(doc.language)?.languageServers?.length || isLibrarySource(doc)) return null;
  const inlay = editorPrefs().inlay;
  if (!inlay.codeVision) return null;
  if (inlay.codeVisionUsages && !usagesBackoff.active(doc.doc) && inlay.codeVisionUsagesPosition !== "right")
    return "usages";
  if (inlay.codeVisionAuthor && !doc.virtual && inlay.codeVisionAuthorPosition !== "right") return "author";
  return null;
}

interface CachedDocUsages {
  doc: Text;
  epoch: number;
  outline: { items: OutlineItem[]; targets: LensTarget[] } | null;
  counts: Map<string, number>;
}

const docUsages = new Map<string, CachedDocUsages>();
let usagesEpoch = 0;
let watchingUsages = false;

function watchUsagesChanges() {
  if (watchingUsages) return;
  watchingUsages = true;
  onEditorEvent((e) => {
    if (e.type === "docChanged" || e.type === "docClosed") usagesEpoch++;
  });
  onIdeEvent("docPatched", () => {
    usagesEpoch++;
  });
  onIdeEvent("workspaceEditApplied", () => {
    usagesEpoch++;
  });
  onIdeEvent("fsChanged", (e) => {
    if (touchesSource(e)) usagesEpoch++;
  });
  onNavigationProvidersChanged(() => {
    usagesEpoch++;
  });
  onIdeEvent("lspRefresh", (e) => {
    if (e.kind === "codeLens") usagesEpoch++;
  });
}

function peekDocUsages(path: string, doc: Text): CachedDocUsages | undefined {
  const entry = docUsages.get(path);
  return entry && entry.doc === doc && entry.epoch === usagesEpoch ? entry : undefined;
}

function ensureDocUsages(path: string, doc: Text): CachedDocUsages {
  let entry = docUsages.get(path);
  if (!entry || entry.doc !== doc || entry.epoch !== usagesEpoch) {
    entry = { doc, epoch: usagesEpoch, outline: null, counts: new Map() };
  }
  docUsages.delete(path);
  docUsages.set(path, entry);
  if (docUsages.size > MAX_CACHED_DOCS) docUsages.delete(docUsages.keys().next().value!);
  return entry;
}

const setLenses = StateEffect.define<CodeLens[]>();

/** The lenses shown, and whether a pass has set them yet (before that, only rows held from the syntax tree). */
interface LensState {
  lenses: CodeLens[];
  counted: boolean;
}

const targetKey = (t: LensTarget) => `${t.line}:${t.col}:${t.name}`;

function buildTargetLenses(
  state: EditorState,
  doc: NonNullable<ReturnType<typeof docOf>>,
  targets: readonly LensTarget[],
  counts: ReadonlyMap<string, number>,
  incomplete: ReadonlySet<string>,
  lines: readonly BlameLine[] | null | undefined,
  shown: ReadonlyMap<number, CodeLens>,
  authorHints?: WeakMap<LensTarget, CodeLens>,
): CodeLens[] {
  const text = state.doc;
  const usagesWanted = usagesEnabled() && !isLibrarySource(doc);
  const usages = usagesWanted && !usagesBackoff.active(doc.doc);
  const authors = authorEnabled() && !doc.virtual;
  const allowNoUsages = editorPrefs().inlay.codeVisionNoUsages;
  const holdKind = placeholderSyntax(state) ? placeholderHoldKind(state) : null;
  const holdUsages = usages && holdKind === "usages";
  const holdAuthor = authors && holdKind === "author" && lines === undefined;
  const lenses: CodeLens[] = [];
  // WebStorm's Code Vision on a Vue or Svelte component: its usages from other files, on request.
  if (usagesWanted && (doc.language === "vue" || doc.language === "svelte") && !doc.virtual) {
    const path = doc.path;
    lenses.push({
      pos: 0,
      title: tx("Show component usages"),
      tooltip: tx("Find where this component is imported and used"),
      order: 5,
      kind: "usages",
      run: () => void import("@/editor/refactor").then((m) => m.showFileUsages(path)),
    });
  }
  for (const t of targets) {
    const offset = posToOffset(text, { line: t.line, col: t.col });
    const cached = authors && lines && authorHints?.get(t);
    const who = !cached && authors && lines && t.author !== false ? authorSummary(lines, t.startLine, t.endLine) : null;
    if (cached) lenses.push(cached);
    else if (who) {
      const hint: CodeLens = {
        pos: offset,
        title: authorLabel(who),
        tooltip: authorTooltip(who),
        icon: "user",
        order: 20,
        kind: "author",
        run: toggleAnnotations,
      };
      authorHints?.set(t, hint);
      lenses.push(hint);
    } else if (holdAuthor && t.author !== false)
      lenses.push({ pos: offset, title: usagesLabel(0), order: 20, kind: "author", placeholder: true });
    const k = targetKey(t);
    const n = usages ? counts.get(k) : undefined;
    if (n !== undefined) {
      if (n === 0 && !allowNoUsages) continue;
      // An entry point is used by the runtime, not the source: no usages hint, as for Java's main.
      if (
        n === 0 &&
        doc.language === "go" &&
        t.name === "main" &&
        !doc.path.endsWith("_test.go") &&
        isGoEntryPoint(state, offset)
      )
        continue;
      const run: NonNullable<CodeLens["run"]> = (v) => {
        const current = v.state.facet(codeLenses).find((l) => l.run === run);
        if (current) openUsages(v, Math.min(current.pos, v.state.doc.length));
      };
      lenses.push({
        pos: offset,
        title: usagesLabel(n),
        tooltip: tx`Show usages of ${t.name}`,
        order: 10,
        kind: "usages",
        run,
      });
      continue;
    }
    // No fresh count: keep the lens already shown (with its mapped position)
    // until a complete answer replaces it.
    if (!usagesWanted) continue;
    const stale = shown.get(t.line);
    if (stale && (allowNoUsages || stale.title !== usagesLabel(0))) lenses.push(stale);
    // Still counting: hold its row until the count arrives.
    else if (!stale && holdUsages && !counts.has(k) && !incomplete.has(k))
      lenses.push({ pos: offset, title: usagesLabel(0), order: 10, kind: "usages", placeholder: true });
  }
  return lenses;
}

const NO_INCOMPLETE: ReadonlySet<string> = new Set();
const NO_SHOWN: ReadonlyMap<number, CodeLens> = new Map();

const held = (state: EditorState): LensState => {
  const doc = state.facet(lspDoc);
  if (doc) {
    const warm = peekDocUsages(doc.path, state.doc);
    if (warm?.outline) {
      const blame = authorEnabled() && !doc.virtual ? cachedBlameFor(doc.path, state.doc) : null;
      return {
        lenses: buildTargetLenses(state, doc, warm.outline.targets, warm.counts, NO_INCOMPLETE, blame, NO_SHOWN),
        counted: true,
      };
    }
  }
  const kind = placeholderHoldKind(state);
  return {
    lenses: kind ? placeholderLenses(state, kind) : [],
    counted: false,
  };
};

const lensField = StateField.define<LensState>({
  create: held,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setLenses)) return { lenses: e.value, counted: true };
    // Until the first pass, the rows held follow the syntax tree as it is parsed: the language
    // loads and the parser works past the first screen after the editor opens.
    if (!value.counted && syntaxTree(tr.state) !== syntaxTree(tr.startState)) return held(tr.state);
    if (!tr.docChanged || !value.lenses.length) return value;
    // Keep lenses on their lines while typing; drop ones whose line was deleted.
    const out: CodeLens[] = [];
    for (const l of value.lenses) {
      const pos = tr.changes.mapPos(l.pos, -1, MapMode.TrackDel);
      if (pos !== null) out.push({ ...l, pos });
    }
    return { ...value, lenses: out };
  },
  provide: (f) => codeLenses.from(f, (v) => v.lenses),
});
const authorEnabled = () => editorPrefs().inlay.codeVision && editorPrefs().inlay.codeVisionAuthor;

/** The author hint runs Annotate with Git Blame: it shows the file's annotations, or closes them when shown. */
function toggleAnnotations(view: EditorView) {
  view.focus();
  void executeAction("vcs.annotate");
}

function openUsages(view: EditorView, offset: number) {
  view.dispatch({ selection: EditorSelection.cursor(offset), userEvent: "select.lens" });
  view.focus();
  void executeAction("find.showUsages");
}

class UsagesLensPlugin {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** When the pass under way began, until its counts are in. */
  private passStart: number | null = null;
  /** How long counting everything on screen takes here, as far as the passes so far show. */
  private passCost = 0;
  /** No pass starts before this moment: the last edit put it off by `passCost`. */
  private heldUntil = 0;
  /** `${line}:${col}:${name}` → count, valid for `cacheDoc`. */
  private cache = new Map<string, number>();
  private cacheDoc: Text | null = null;
  private outline: { doc: Text; items: OutlineItem[]; targets: LensTarget[] } | null = null;
  /** Author hints by declaration, and what else they were built from: blame, settings and translations. */
  private authorHints = new WeakMap<LensTarget, CodeLens>();
  private authorInputs: readonly unknown[] = [];
  private generation = 0;
  private activeGeneration: number | null = null;
  private viewportChanged = false;
  private pending = new Set<RequestId>();
  /** Keys whose count came back incomplete (the server was indexing): not shown, asked again once it settles. */
  private incomplete = new Set<string>();
  /** Times each key's count came back incomplete, for the passes that ask again before it settles. */
  private retries = new Map<string, number>();
  private unsubscribe: () => void;
  private offReady: () => void;
  private offSettled: () => void;
  private offBlame: () => void;
  private offChanges: () => void;
  private offNavigation: () => void;
  private skipped = false;
  /** A pass was cut short or held back by a foreground request, and runs once it is done. */
  private yielded = false;
  /** Reference requests still running on the server, including ones already cancelled. */
  private inflight = 0;
  /** A Dart pass is waiting for `inflight` to reach 0 before asking again. */
  private drain = false;
  private closed = false;

  constructor(private view: EditorView) {
    watchUsagesChanges();
    this.refresh(INITIAL_DELAY_MS);
    this.unsubscribe = useProject.subscribe((s, prev) => {
      if (s.settings === prev.settings) return;
      this.heldUntil = 0;
      this.refresh(INITIAL_DELAY_MS);
    });
    // Counts computed while the server was indexing may be incomplete. Counting can itself make a server
    // send this, so these keep the longer delay.
    this.offReady = onLspRefresh("codeLens", () => this.invalidate());
    this.offSettled = onServerSettled(() => {
      if (!this.incomplete.size) return;
      this.incomplete.clear();
      this.retries.clear();
      this.refresh(INITIAL_DELAY_MS);
    });
    this.offBlame = onBlameInvalidated(() => this.refresh(INITIAL_DELAY_MS));
    // Requests the user waits for go first (Go to Declaration, ⌥↵, a refactoring): counts search
    // the whole project on the same server, so in-flight ones are cancelled and asked again once
    // the user's request is done.
    this.offNavigation = onForeground((foreground) => {
      if (foreground) {
        if (!this.pending.size) return;
        this.cancel();
        this.yielded = true;
      } else if (this.yielded) {
        this.yielded = false;
        this.schedule(INITIAL_DELAY_MS);
      }
    });
    // Counts cover the whole project, so a change anywhere can outdate them
    // while this view is hidden and skips its passes: another document's edit
    // (the call sites) or a closed unsaved buffer, a backend patch (a
    // refactoring), a file changed on disk, or a plugin index batch (an XML
    // statement is indexed after its Java declaration). This view's own edits
    // already refresh through `update`.
    const offDocs = onEditorEvent((e) => {
      if (e.type === "docChanged" && e.doc !== docOf(this.view)?.doc) this.invalidate(EDIT_DELAY_MS);
      else if (e.type === "docClosed") this.invalidate(EDIT_DELAY_MS);
    });
    const offPatches = onIdeEvent("docPatched", (e) => {
      if (e.doc !== docOf(this.view)?.doc) this.invalidate(EDIT_DELAY_MS);
    });
    const offBackend = [
      onIdeEvent("workspaceEditApplied", () => this.invalidate(EDIT_DELAY_MS)),
      onIdeEvent("fsChanged", (e) => {
        if (touchesSource(e)) this.invalidate(EDIT_DELAY_MS);
      }),
      onNavigationProvidersChanged(() => this.invalidate(EDIT_DELAY_MS)),
    ];
    this.offChanges = () => {
      offDocs();
      offPatches();
      offBackend.forEach((off) => off());
    };
  }

  /** Counts are cached until anything in the project may have changed them. */
  private invalidate(delayMs = EDIT_DELAY_MS) {
    this.cache = new Map();
    this.cacheDoc = null;
    this.incomplete.clear();
    this.retries.clear();
    this.refresh(delayMs);
  }

  update(u: ViewUpdate) {
    // A re-shown tab ran nothing while hidden, and its counts may have been
    // invalidated meanwhile; when they are cached the pass only redraws.
    if (u.docChanged) {
      this.cancel();
      // An edit outdates every count on screen. On a server that takes seconds to count them again,
      // a pass in each short pause delays the completion of the next word typed.
      this.heldUntil = performance.now() + Math.min(this.passCost, MAX_EDIT_DELAY_MS);
      this.schedule(EDIT_DELAY_MS);
    } else if (u.viewportChanged || shownAgain(u)) {
      // Scrolling and layout changes don't invalidate references. Keep the current
      // batch's counts and look at the latest viewport once they come back.
      if (this.activeGeneration === this.generation) this.viewportChanged = true;
      else {
        this.heldUntil = 0;
        this.schedule(shownAgain(u) ? INITIAL_DELAY_MS : SCROLL_DELAY_MS);
      }
    }
  }

  private schedule(baseDelay = INITIAL_DELAY_MS) {
    clearTimeout(this.timer);
    const delay = Math.max(baseDelay, this.heldUntil - performance.now());
    this.timer = setTimeout(() => void this.run(), delay);
  }

  /** Notes how long the pass took. One that did not count everything only shows a whole one takes at least as long. */
  private endPass(whole = false) {
    if (this.passStart === null) return;
    const took = performance.now() - this.passStart;
    this.passStart = null;
    this.passCost = whole ? took : Math.max(this.passCost, took);
  }

  private cancel() {
    this.endPass();
    this.generation++;
    this.viewportChanged = false;
    for (const id of this.pending) void commands.cancelRequest(id).catch(() => {});
    this.pending.clear();
  }

  private refresh(delayMs = INITIAL_DELAY_MS) {
    this.cancel();
    this.schedule(delayMs);
  }

  private publishLenses(
    doc: NonNullable<ReturnType<typeof docOf>>,
    targets: readonly LensTarget[],
    lines: readonly BlameLine[] | null | undefined,
  ) {
    const view = this.view;
    const shown = new Map<number, CodeLens>();
    for (const l of view.state.facet(codeLenses)) {
      if (l.kind === "usages" && !l.placeholder) shown.set(view.state.doc.lineAt(l.pos).number - 1, l);
    }
    // Scrolling changes only which usages are counted, so author hints are kept until one of these is replaced.
    const inputs = [lines, useProject.getState().settings, useI18n.getState()];
    if (inputs.some((input, i) => input !== this.authorInputs[i])) {
      this.authorInputs = inputs;
      this.authorHints = new WeakMap();
    }
    const { cache, incomplete, authorHints } = this;
    const lenses = buildTargetLenses(view.state, doc, targets, cache, incomplete, lines, shown, authorHints);
    const before = view.state.field(lensField);
    if (!before.counted || !sameLenses(before.lenses, lenses)) view.dispatch({ effects: setLenses.of(lenses) });
  }

  private async run() {
    const view = this.view;
    this.skipped = !view.dom.isConnected;
    if (this.skipped) return;
    const doc = docOf(view);
    if (!doc) return;
    if (inForeground()) {
      this.yielded = true;
      return;
    }
    // Dart's analyzer does not cancel promptly; a new wave on top of a cancelled one stalls it.
    if (doc.language === "dart" && this.inflight > 0) {
      this.drain = true;
      return;
    }
    const gen = this.generation;
    if (this.activeGeneration === gen) {
      this.viewportChanged = true;
      return;
    }
    const usagesWanted = usagesEnabled() && !isLibrarySource(doc);
    const usages = usagesWanted && !usagesBackoff.active(doc.doc);
    const authors = authorEnabled() && !doc.virtual;
    if (!usagesWanted && !authors) {
      if (view.state.field(lensField).lenses.length) view.dispatch({ effects: setLenses.of([]) });
      return;
    }
    // Top rows no longer come (switched off, placed at line end, or the server is unavailable): free held rows.
    const shownNow = view.state.field(lensField).lenses;
    if (!placeholderHoldKind(view.state) && shownNow.some((l) => l.placeholder))
      view.dispatch({ effects: setLenses.of(shownNow.filter((l) => !l.placeholder)) });
    const text = view.state.doc;
    const wanted = () => gen === this.generation && view.state.doc === text;
    // Blame runs beside the reference requests; it never holds up the counts.
    const blame = authors ? blameFor(doc.path, text) : Promise.resolve(null);
    const shared = ensureDocUsages(doc.path, text);
    if (this.cacheDoc !== text || this.cache !== shared.counts) {
      this.cache = shared.counts;
      this.incomplete = new Set();
      this.retries = new Map();
      this.cacheDoc = text;
    }
    if (shared.outline && this.outline?.doc !== text) {
      this.outline = { doc: text, ...shared.outline };
    }
    const whole = usages && !this.cache.size && !this.incomplete.size;
    this.activeGeneration = gen;
    this.passStart = performance.now();
    try {
      if (this.outline?.doc !== text) {
        const items = await lspRequest(() => commands.docOutline(doc.doc), wanted);
        if (!wanted()) return;
        const targets = lensTargets(items, doc.language, text);
        this.outline = { doc: text, items, targets };
        shared.outline = { items, targets };
      }
      const { from, to } = view.viewport;
      const viewFirst = text.lineAt(from).number - 1;
      const viewLast = text.lineAt(to).number - 1;
      const firstLine = Math.max(0, viewFirst - MARGIN_LINES);
      const lastLine = viewLast + MARGIN_LINES;
      const viewDistance = (t: LensTarget) =>
        t.line < viewFirst ? viewFirst - t.line : t.line > viewLast ? t.line - viewLast : 0;
      const visible = this.outline.targets
        .filter((t) => t.line >= firstLine && t.line <= lastLine)
        .sort((a, b) => viewDistance(a) - viewDistance(b) || a.line - b.line)
        .slice(0, MAX_PER_PASS)
        .sort((a, b) => a.line - b.line);
      const todo = usages
        ? visible.filter(
            (t) =>
              !this.cache.has(targetKey(t)) &&
              !this.incomplete.has(targetKey(t)) &&
              !skipInheritedLifecycleUsages(doc.language, t.name, text, t.line),
          )
        : [];
      let unavailable = false;
      let retry = false;
      // A base file is outlined once per pass, however many of its methods are overridden here.
      const outlines: OutlineCache = new Map([[doc.path, Promise.resolve(this.outline.items)]]);
      const concurrency = doc.language === "dart" ? DART_CONCURRENCY : CONCURRENCY;
      for (let i = 0; i < todo.length && !unavailable; i += concurrency) {
        if (inForeground()) {
          this.yielded = true;
          return;
        }
        if (!wanted()) return;
        // oxlint-disable-next-line no-await-in-loop -- batched in groups of CONCURRENCY; a batch's flags decide whether the next batch runs
        await Promise.all(
          todo.slice(i, i + concurrency).map(async (t) => {
            const request = nextRequestId();
            this.inflight++;
            try {
              // Opening candidate files for each count triggers expensive server analysis.
              // Only an explicit Find Usages should widen the server's scope.
              const references = (target: number, at: Pos) =>
                lspRequest(() => {
                  this.pending.add(request);
                  return commands.lspReferences(request, target, at, false, false, false, true, new Channel());
                }, wanted);
              const at = { line: t.line, col: t.col };
              const own = await references(doc.doc, at);
              if (!wanted()) return;
              const methods = await overriddenMethods(doc.path, doc.doc, at, outlines);
              const inherited = await overriddenReferences(methods, references);
              const refs = inherited.length
                ? dedupeLocations([own, ...inherited].flatMap((r) => r.locations))
                : own.locations;
              const incomplete = [own, ...inherited].some((r) => r.incomplete);
              if (wanted()) {
                const k = targetKey(t);
                if (!incomplete) this.cache.set(k, refs.length);
                else {
                  const tries = (this.retries.get(k) ?? 0) + 1;
                  this.retries.set(k, tries);
                  if (tries > INCOMPLETE_RETRIES) this.incomplete.add(k);
                  else retry = true;
                }
              }
            } catch (e) {
              if (wanted() && isUnavailable(e)) unavailable = true;
            } finally {
              this.pending.delete(request);
              this.inflight--;
              if (this.inflight === 0 && this.drain && !this.closed) {
                this.drain = false;
                this.schedule(INITIAL_DELAY_MS);
              }
            }
          }),
        );
        if (!wanted()) return;
        if (this.viewportChanged) break;
      }
      if (unavailable) usagesBackoff.mark(doc.doc);
      this.endPass(whole && !unavailable && !retry && !this.incomplete.size && !this.viewportChanged);
      if (retry) this.schedule(RETRY_DELAY_MS);
      const lines = await blame;
      if (!wanted()) return;
      this.publishLenses(doc, this.outline.targets, lines);
    } catch (e) {
      if (wanted() && isUnavailable(e)) {
        usagesBackoff.mark(doc.doc);
        const shown = view.state.field(lensField).lenses;
        if (shown.some((l) => l.placeholder))
          view.dispatch({ effects: setLenses.of(shown.filter((l) => !l.placeholder)) });
      }
    } finally {
      if (this.activeGeneration === gen) {
        this.activeGeneration = null;
        this.endPass();
        if (this.viewportChanged && wanted() && !this.closed) {
          this.viewportChanged = false;
          this.schedule(SCROLL_DELAY_MS);
        }
      }
    }
  }

  destroy() {
    this.closed = true;
    clearTimeout(this.timer);
    this.unsubscribe();
    this.offReady();
    this.offSettled();
    this.offBlame();
    this.offChanges();
    this.offNavigation();
    this.cancel();
  }
}

function sameLenses(a: readonly CodeLens[], b: readonly CodeLens[]) {
  return (
    a.length === b.length &&
    a.every(
      (l, i) =>
        l.pos === b[i]!.pos &&
        l.title === b[i]!.title &&
        l.tooltip === b[i]!.tooltip &&
        !!l.placeholder === !!b[i]!.placeholder,
    )
  );
}

export function usagesLensExtension(): Extension {
  return [lensField, ViewPlugin.fromClass(UsagesLensPlugin)];
}
