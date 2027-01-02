import {
  contributedNavigation,
  navigationEpoch,
  onNavigationProvidersChanged,
  type NavigationMatch,
} from "../navigationProviders";
/**
 * Go to declaration / implementation / type declaration (⌘B, ⌥⌘B, ⇧⌘B,
 * ⌘-click with a link underline while ⌘ is held, and a plain middle-button
 * click), the multiple-targets chooser, and document highlights (occurrences
 * of the symbol at the caret, plus the sticky find.highlightUsages variant).
 */
import {
  countColumn,
  EditorSelection,
  Prec,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Text,
} from "@codemirror/state";
import { setSearchQuery } from "@codemirror/search";
import { findChangedRanges, setFindOpen } from "@/editor/core/cm/find";
import { ensureSyntaxTree, foldedRanges, foldState, highlightingFor, syntaxTree } from "@codemirror/language";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { syntaxHighlightField } from "@/editor/core/cm/syntaxHighlight";
import { columnWidth, LINE_INSET } from "@/editor/core/cm/lineInset";
import {
  closeHoverTooltips,
  Decoration,
  EditorView,
  hasHoverTooltips,
  ViewPlugin,
  keymap,
  showTooltip,
  type DecorationSet,
  type Tooltip,
  type ViewUpdate,
} from "@codemirror/view";
import { Channel } from "@tauri-apps/api/core";
import {
  call,
  commands,
  isCancelled,
  nextRequestId,
  type DocId,
  type GotoKind,
  type Highlight,
  type Location,
  type OutlineItem,
  type Pos,
  type RequestId,
  type SymbolKind,
  type WebReferenceKind,
} from "@/platform/ipc";
import {
  CONTRIBUTED_DEFINITION,
  contributedAtAll,
  activeEditor,
  editorsFor,
  whenSynced,
  type ContributedDefinition,
  type EditorDocContext,
  openCodeLocation,
  scrollbarMarks,
  type ScrollbarMark,
} from "@/editor/api";
import { structure } from "@/editor/structure";
import { executeAction } from "@/platform/actions";
import { basename, relativePath, useProject } from "@/platform/project";
import { materializedLibraryContainer } from "@/platform/libraryOrigin";
import { fileIconName } from "@/ui";
import {
  NO_SERVER,
  debounce,
  docOf,
  isUnavailable,
  lspDoc,
  lspRequest,
  reportLspError,
  viaWorkingCopy,
  workingCopyTarget,
} from "./lsp";
import { offsetToPos, offsetsToRange, rangeContains, rangeToOffsets } from "./positions";
import { componentRegistration, globalComponentRegistration, tagNameAt } from "./vueComponentRegistration";
import { cancelRequest, streamSearch } from "@/platform/textSearch";
import { javaPackageAt, javaPackageDir } from "./javaPackageNavigation";
import {
  javaModuleNameAt,
  javaModuleTarget,
  javaModuleTargetCached,
  warmJavaModuleNavigation,
} from "./javaModuleNavigation";
import { javaServiceTypeAt, javaServiceTypeProbe, javaServiceTypeTarget } from "./javaServiceTypeNavigation";
import { propertyKeyAt, propertyKeyTargets } from "./propertyKeyNavigation";
import { STRING_KEY_LANGUAGES, stringKeyTargets } from "./stringKeyNavigation";
import {
  SYNTAX_NOTE,
  declarationFallback,
  identifierText,
  importedClassDefinitions,
  indexDefinitions,
  isDeclarationName,
  isSelfTarget,
  localHighlights,
  projectIndexDefinitions,
  usageRole,
  type DeclarationTarget,
  type LocalHighlight,
} from "./syntaxFallback";
import { workflowUsesAt } from "./githubWorkflows";
import { showHint, showPendingHint } from "./hint";
import { outsideProjectReason } from "./outsideProject";
import { caretAnchor, openPopup, updatePopup, type ListPopupItem } from "./popupStore";
import { phpTypeName, readManyFileLines, targetLabel, withDocument } from "./files";
import {
  documentLinks,
  followReference,
  fragmentOffset,
  knownLinks,
  linkReference,
  referenceAt,
  textReference,
} from "./links";
import { featureBackoff } from "./availability";
import { foregroundStarted } from "./foreground";
import { currentGesture, lastGesture, nextGesture } from "./gesture";
import { declarationSummary, renderCode } from "./markdown";
import { languageSemantics } from "./semantic/languages";
import { enclosingType } from "@/editor/navigation/lineMarkers";
import { isPythonPath, projectPythonHierarchy, pythonImplementationTargets } from "@/editor/navigation/pythonHierarchy";
import { importBindings } from "@/editor/navigation/inheritanceGraph";
import { editorPrefs } from "@/platform/editorSettings";
import { isVirtualUri, virtualContainer } from "@/platform/virtualDocs";
import { isAddCaretGesture, isRectangularSelectionGesture } from "@/editor/core/cm/multiCaret";
import { dispatchMouseShortcut, shortcutLabel } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import {
  isNavigationGesture,
  isNavigationHoverGesture,
  onNavigationModifier,
  navigationModifierHeld,
  pointerTarget,
} from "@/platform/navigationModifier";
import { create } from "zustand";
import { tx } from "@/platform/i18n";
import { charAround, IDENTIFIER_CHAR, identifierAround } from "@/platform/codePoints";
import { cssVariableAt, STYLESHEETS } from "./cssVariables";
import { sassDeclaration } from "./sassMembers";
import {
  CONFIGURATION_NAVIGATION_MAX_AGE,
  configurationNavigationRevision,
  navigationWord,
  hasConfigurationNavigation,
  invalidateConfigurationNavigation,
  isConfigurationDocument,
  requestNavigation,
  definitionOriginAt,
} from "./configurationNavigation";

const highlightsBackoff = featureBackoff();

/** Quick documentation brings completion and the intentions along: a window without them loads it on demand. */
const loadHover = () => import("./hover");

export async function navigateTo(loc: Location) {
  await openCodeLocation(loc.path, { line: loc.range.start.line, col: loc.range.start.col });
}

const CLANGD_LANGUAGES = new Set(["c", "cpp", "objective-c", "objective-cpp"]);
const CLANGD_SYNTAX_NOTE = "Based on syntax and the project index";
const NAME_MATCH_NOTE = "Matched by name only";
const C_HEADER = /\.(?:h|hh|hpp|hxx|h\+\+|cuh)$/i;

/** `pki_check_bin` for `.../pki_check_bin.h`: the stem a source counterpart shares. */
function fileStem(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
}

/**
 * `pki_check_bin.c` for `pki_check_bin.h`, or every source when no stem matches: the same
 * declaration can be implemented in another component (a kernel tree holds many copies).
 */
function counterpartSources(header: string, sources: readonly DeclarationTarget[]): readonly DeclarationTarget[] {
  const stem = fileStem(header);
  const own = sources.filter((l) => fileStem(l.path) === stem);
  return own.length ? own : sources;
}

/**
 * Header definitions that implement the name for the caret. A `static inline` function is
 * implemented in a header, and same-named inline functions live in unrelated headers: the
 * server's target header, the caret's own file and their stems name the right one.
 */
function relatedHeaderDefinitions(
  path: string,
  targets: readonly DeclarationTarget[],
  headers: readonly DeclarationTarget[],
): readonly DeclarationTarget[] {
  const paths = new Set([path, ...targets.map((l) => l.path)]);
  const exact = headers.filter((l) => paths.has(l.path));
  if (exact.length) return exact;
  const stems = new Set([...paths].filter((p) => C_HEADER.test(p)).map(fileStem));
  return headers.filter((l) => stems.has(fileStem(l.path)));
}

const IMPLEMENTATION_KINDS = new Set(["function", "method", "constructor"]);

/** Function definitions first; macros only when the name has no function implementation. */
function implementationDefinitions(definitions: readonly DeclarationTarget[]): readonly DeclarationTarget[] {
  const functions = definitions.filter((l) => l.kind === undefined || IMPLEMENTATION_KINDS.has(l.kind));
  return functions.length ? functions : definitions;
}

/** One target per file: conditional branches (`#ifdef` / `#else`) define the same function twice. */
function onePerFile(locs: readonly DeclarationTarget[]): DeclarationTarget[] {
  const seen = new Set<string>();
  return locs.filter((l) => {
    if (seen.has(l.path)) return false;
    seen.add(l.path);
    return true;
  });
}

/** `#include` names written in `text`. */
function includeNames(text: Text): string[] {
  const out: string[] = [];
  for (let line = 1; line <= text.lines; line++) {
    const name = /^\s*#\s*include\s*[<"]([^>"]+)[>"]/.exec(text.line(line).text)?.[1];
    if (name) out.push(name.replace(/\\/g, "/"));
  }
  return out;
}

/** Whether `path` is a header the current file includes (`<linux/compat.h>` -> `.../include/linux/compat.h`). */
function fromIncludedHeader(path: string, includes: readonly string[]): boolean {
  const normalized = path.replace(/\\/g, "/");
  return includes.some((include) => normalized.endsWith(`/${include}`) || normalized === include);
}

const NOT_FOUND: Record<GotoKind, string> = {
  definition: "Cannot find declaration to go to",
  declaration: "Cannot find declaration to go to",
  implementation: "No implementations found",
  typeDefinition: "Cannot find type declaration",
};

const KEYWORD_HIGHLIGHTER = tagHighlighter([{ tag: t.keyword, class: "tok-keyword" }]);

/**
 * IDEA: Go to Declaration on a keyword (`if`, `return`, …) stays quiet when nothing is found.
 * Reads both the backend tree-sitter highlights and the Lezer syntax tree, so the request is
 * still sent and only the "cannot find" message is suppressed.
 */
function isKeywordAt(view: EditorView, offset: number): boolean {
  const word = navigationWord(view, offset);
  if (!word) return false;
  const keywordClass = highlightingFor(view.state, [t.keyword]) ?? "tok-keyword";
  const backend = view.state.field(syntaxHighlightField, false);
  let keyword = false;
  backend?.between(word.from, word.to, (_from, _to, mark) => {
    if (mark.spec.class === keywordClass) keyword = true;
  });
  if (keyword) return true;
  const tree = ensureSyntaxTree(view.state, word.to, 50) ?? syntaxTree(view.state);
  highlightTree(
    tree,
    KEYWORD_HIGHLIGHTER,
    () => {
      keyword = true;
    },
    word.from,
    word.to,
  );
  return keyword;
}

const TITLES: Record<GotoKind, string> = {
  definition: "Choose Declaration",
  declaration: "Choose Declaration",
  implementation: "Choose Implementation",
  typeDefinition: "Choose Type Declaration",
};

export function dedupeLocations<T extends Location>(locs: readonly T[]): T[] {
  const seen = new Set<string>();
  return locs.filter((l) => {
    const k = `${l.path}:${l.range.start.line}:${l.range.start.col}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Last segments of an absolute path, `…`-prefixed (IDEA's Go to File style). */
function tailPath(path: string, keep = 2): string {
  const parts = path.split("/");
  return parts.length <= keep ? path : `…/${parts.slice(-keep).join("/")}`;
}

/** The `path:line` after a chooser row's name: project-relative, or a `…`-tail outside the project. */
function chooserWhere(root: string, path: string, line: number): string {
  if (isVirtualUri(path)) return `${virtualContainer(path)}:${line}`;
  const container = materializedLibraryContainer(path);
  if (container) return `${container}:${line}`;
  const p = relativePath(root, path);
  return `${p === path ? tailPath(p) : p}:${line}`;
}

/**
 * The index's container for each server target (exact path+range match), keyed by
 * target index; misses (fresh edits, excluded folders, outside the project) fall
 * back to the enclosing-type heuristic. One query per distinct target name; index
 * symbols carry their container already and are not queried.
 */
async function indexContainers(
  locs: readonly DeclarationTarget[],
  names: readonly (string | null)[],
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const byName = new Map<string, number[]>();
  locs.forEach((l, i) => {
    if (l.kind && l.name) return;
    const name = names[i];
    if (name) byName.set(name, (byName.get(name) ?? []).concat(i));
  });
  await Promise.all(
    [...byName].map(async ([name, at]) => {
      try {
        const matches = await call(commands.findSymbols(name, "all", SYMBOL_LIMIT));
        for (const i of at) {
          const l = locs[i]!;
          const hit = matches.find(
            (m) =>
              m.path === l.path && m.range.start.line === l.range.start.line && m.range.start.col === l.range.start.col,
          );
          if (hit?.container) out.set(i, hit.container);
        }
      } catch {
        // The index is optional here; the heuristic answers instead.
      }
    }),
  );
  return out;
}

const SYMBOL_LIMIT = 500;

const INTERFACE_KINDS = new Set<SymbolKind>(["interface", "trait"]);
/** Most target files whose outline is read for the interface markers. */
const MAX_OUTLINE_FILES = 8;

/**
 * Which targets are an interface / trait or a method declared in one. LSP implementation
 * answers carry no symbol kind, so the target document's outline supplies it: the symbol
 * itself for types, its parent for methods. Unresolvable targets (outline missing, a server
 * without document symbols, a file outside the project) simply get no marker.
 */
async function interfaceFlags(locs: readonly DeclarationTarget[]): Promise<boolean[]> {
  const outlines = new Map<string, OutlineItem[]>();
  const paths = [...new Set(locs.map((l) => l.path))];
  // Reading an outline opens the file in the language server: past a few files the chooser
  // would wait for the server to analyse each one, so it opens with the kinds already known.
  if (paths.length > MAX_OUTLINE_FILES) return locs.map((l) => !!l.kind && INTERFACE_KINDS.has(l.kind));
  await Promise.all(
    paths.map(async (path) => {
      try {
        outlines.set(path, await withDocument(path, (doc) => lspRequest(() => commands.docOutline(doc))));
      } catch {
        outlines.set(path, []);
      }
    }),
  );
  return locs.map((l) => {
    if (l.kind && INTERFACE_KINDS.has(l.kind)) return true;
    const line = l.range.start.line;
    const col = l.range.start.col;
    let found = false;
    const walk = (items: readonly OutlineItem[], parent: SymbolKind | null) => {
      for (const it of items) {
        const s = it.selection_range.start;
        const r = it.range.start;
        if (s.line === line && (s.col === col || (r.line === line && col >= r.col && col <= it.range.end.col))) {
          found = INTERFACE_KINDS.has(it.kind) || (parent !== null && INTERFACE_KINDS.has(parent));
          return;
        }
        walk(it.children, it.kind);
      }
    };
    walk(outlines.get(l.path) ?? [], null);
    return found;
  });
}

/**
 * Popup items for locations: icon + name, the container, and `path:line` (IDEA's chooser rows).
 * `markInterfaces` shows the editor's interface / trait badge in place of the file icon for a
 * target that is one, so it is told apart from the implementations beside it.
 */
export async function locationItems(
  locs: readonly DeclarationTarget[],
  markInterfaces = false,
): Promise<ListPopupItem[]> {
  const files = await readManyFileLines(locs.map((l) => l.path));
  const root = useProject.getState().project?.root ?? "";
  const names = locs.map((l) => targetLabel(files.get(l.path)?.[l.range.start.line] ?? "", l.range.start.col));
  const [indexed, interfaces] = await Promise.all([
    indexContainers(locs, names),
    markInterfaces ? interfaceFlags(locs) : Promise.resolve([] as boolean[]),
  ]);
  const rows = locs.map((l, i) => {
    const where = chooserWhere(root, l.path, l.range.start.line + 1);
    // Index symbols carry their container; server targets take the index's answer or the enclosing type.
    const indexSymbol = !!(l.kind && l.name);
    const line = files.get(l.path)?.[l.range.start.line] ?? "";
    const label = l.name ?? phpTypeName(l.path, line, l.range.start.col) ?? names[i] ?? basename(l.path);
    const container = indexSymbol ? l.container : (indexed.get(i) ?? enclosingType(files.get(l.path), l));
    return { l, where, label, container: container || null, indexSymbol, isInterface: interfaces[i] ?? false };
  });
  // Targets that all share one name (the implementations of a method) are told apart, and
  // speed-searched, by their containers, which become the rows' text.
  const byContainer = rows.length > 1 && rows.every((r) => r.container && r.label === rows[0]!.label);
  return rows.map(({ l, where, label, container, indexSymbol, isInterface }, i) => {
    // The outline is what knows an implementation answer points at an interface.
    const symbol = isInterface ? "interface" : indexSymbol ? l.kind! : undefined;
    return {
      id: `${i}`,
      label: byContainer ? container! : label,
      target: { container: byContainer ? null : container, path: where },
      ...(symbol ? { symbol } : { icon: fileIconName(basename(l.path), l.path) }),
      location: { path: l.path, line: l.range.start.line },
      run: () => navigateTo(l),
    };
  });
}

/** "Choose Implementation of foo (3 found)". */
export function chooserTitle(kind: GotoKind, name: string | null, count: number | string, fromSyntax = false): string {
  if (kind === "implementation" && !fromSyntax)
    return name ? tx`Choose Implementation of ${name} (${count} found)` : tx`Choose Implementation (${count} found)`;
  return `${TITLES[kind]}${name ? ` of ${name}` : ""} (${count} found${fromSyntax ? ", based on syntax" : ""})`;
}

/** The chooser's title while the server is still searching for more. */
function searchingTitle(name: string | null, count: number): string {
  return name
    ? tx`Choose Implementation of ${name} (${count} found, searching…)`
    : tx`Choose Implementation (${count} found, searching…)`;
}

function nameAt(view: EditorView, offset: number): string | null {
  const word = navigationWord(view, offset);
  return word ? view.state.sliceDoc(word.from, word.to) : null;
}

/**
 * Go to Implementation whose chooser opens with the implementations the server finds first
 * (Java: the project's) while it searches on (the dependencies'), and fills in when it ends.
 * Closing the chooser cancels the search.
 */
function streamedImplementations(view: EditorView, offset: number, onOpen: () => void, superseded: () => boolean) {
  const name = nameAt(view, offset);
  let current: RequestId | null = null;
  let finished = false;
  let opened = false;
  let closed = false;
  let first: DeclarationTarget[] = [];
  let showing: Promise<void> = Promise.resolve();
  return {
    request(doc: DocId, pos: Pos): Promise<DeclarationTarget[]> {
      const request = (current = nextRequestId());
      finished = false;
      const channel = new Channel<Location[]>();
      channel.onmessage = (locs) => {
        if (finished || opened || current !== request || !locs.length || superseded()) return;
        opened = true;
        first = dedupeLocations(locs);
        showing = locationItems(first, true).then((items) => {
          // All of them arrived meanwhile: shown as usual.
          if (finished || superseded()) {
            opened = false;
            return;
          }
          openPopup({
            kind: "list",
            anchor: caretAnchor(view, offset),
            targetKind: "implementation",
            title: searchingTitle(name, first.length),
            busy: true,
            items,
            pin: pinToFind(name ?? "", first),
            onClose: () => {
              closed = true;
              if (!finished) void commands.cancelRequest(request).catch(() => {});
            },
          });
          onOpen();
        });
      };
      return lspRequest(() => commands.lspGotoImplementation(request, doc, pos, channel)).finally(() => {
        finished = true;
      });
    },
    /** Whether the chooser opened with the first ones (and so the search's result goes there). */
    async opened(): Promise<boolean> {
      await showing;
      return opened;
    },
    /** Fills the opened chooser with all of them, after those it shows. */
    async complete(locs: readonly DeclarationTarget[]) {
      if (closed || superseded()) return;
      const all = dedupeLocations([...first, ...locs]);
      const items = await locationItems(all, true);
      if (closed || superseded()) return;
      updatePopup("list", {
        title: chooserTitle("implementation", name, all.length),
        busy: false,
        items,
        pin: pinToFind(name ?? "", all),
      });
    },
  };
}

/** Pin button of the targets chooser: the targets as a Find tool window tab (code-insight). */
export function pinToFind(symbol: string, locations: readonly Location[], note?: string) {
  return {
    label: "Open in Find Tool Window",
    run: () => void executeAction("find.showUsageResults", note ? { symbol, locations, note } : { symbol, locations }),
  };
}

/** When each editor's document last changed (`performance.now()`). */
const editedAt = new WeakMap<EditorView, number>();

/**
 * Some servers analyse an edit asynchronously and answer from the previous
 * version meanwhile (kotlin-language-server: nothing for ~300 ms after typing).
 * An empty answer right after an edit is asked again a few times.
 */
async function gotoAfterEdits(
  view: EditorView,
  request: () => Promise<DeclarationTarget[]>,
  superseded: () => boolean,
) {
  for (let attempt = 0; ; attempt++) {
    // oxlint-disable-next-line no-await-in-loop -- a retry re-asks only after the previous answer was empty and still fresh
    const locs = await request();
    if (locs.length || attempt >= 3 || superseded() || performance.now() - (editedAt.get(view) ?? -Infinity) > 1500)
      return locs;
    // oxlint-disable-next-line no-await-in-loop -- waits before the next retry; `superseded()` is checked again after the delay
    await new Promise((r) => setTimeout(r, 250));
    if (superseded()) return [];
  }
}

const pendingGestureHints = new WeakMap<EditorView, () => void>();

/**
 * Starts a go-to gesture on `view`, superseding the one before (its pending hint closes): the
 * result is true once a later gesture, an edit or a closed editor outdates this one.
 */
export function startGesture(view: EditorView): () => boolean {
  const gesture = nextGesture(view);
  pendingGestureHints.get(view)?.();
  const source = view.state.doc;
  const context = docOf(view);
  return () =>
    currentGesture(view) !== gesture || !view.dom.isConnected || view.state.doc !== source || docOf(view) !== context;
}

export async function gotoTargets(view: EditorView, kind: GotoKind, at?: number): Promise<void> {
  if (!docOf(view) && view.state.facet(workingCopyTarget))
    return viaWorkingCopy(view, at ?? view.state.selection.main.head, (v) => gotoTargets(v, kind));
  // Navigating closes the hover popups (quick documentation, problems), as IntelliJ hides its
  // hints: a diff's popups live under `document.body` and would stay over the target's tab.
  if (hasHoverTooltips(view.state)) view.dispatch({ effects: closeHoverTooltips });
  const superseded = startGesture(view);
  // Until the target or the chooser shows: preparing the chooser's rows (file lines, symbols)
  // can take as long as the server's answer.
  const done = showPendingHint(view, tx`Finding navigation target…`);
  pendingGestureHints.set(view, done);
  const navigated = foregroundStarted();
  try {
    await gotoResolved(view, kind, at ?? view.state.selection.main.head, superseded, done);
  } finally {
    navigated();
    done();
    if (pendingGestureHints.get(view) === done) pendingGestureHints.delete(view);
  }
}

/** Hands a gesture on a declaration to Show Usages, whose own hint and popup report its search. */
function showUsagesInstead(done: () => void) {
  done();
  return executeAction("find.showUsages");
}

/** Whether the caret is on the name of a declaration, by the syntax tree (no language server wait). */
async function onDeclarationName(view: EditorView, offset: number): Promise<boolean> {
  const doc = docOf(view);
  if (!doc) return false;
  const pos = offsetToPos(view.state.doc, offset);
  const at = await structure.nodeAt(doc.doc, { start: pos, end: pos }).catch(() => null);
  return isDeclarationName(at);
}

/** Whether the caret is on a function call, not a declaration whose self-target is legitimate. */
async function onCallName(doc: EditorDocContext, pos: Pos): Promise<boolean> {
  const at = await structure.nodeAt(doc.doc, { start: pos, end: pos }).catch(() => null);
  return usageRole(at) === "call";
}

/**
 * Java: a call whose arguments don't fit any method — one still being typed, a stray comma —
 * resolves to nothing in jdtls, while IDEA offers the methods of that name. The candidates of
 * an unqualified call are this file's own methods (its outline); a qualified one needs the
 * receiver's type and stays unanswered.
 */
async function unqualifiedCallTargets(view: EditorView, doc: EditorDocContext, offset: number) {
  if (doc.language !== "java") return [];
  const word = navigationWord(view, offset);
  if (!word) return [];
  const text = view.state.doc;
  const before = text.sliceString(Math.max(0, word.from - 64), word.from).trimEnd();
  const after = text.sliceString(word.to, Math.min(text.length, word.to + 8)).trimStart();
  if (!after.startsWith("(") || /(\.|::|->|\bnew)$/.test(before)) return [];
  const outline = await lspRequest(() => commands.docOutline(doc.doc)).catch(() => []);
  return outlineMethods(outline, text.sliceString(word.from, word.to)).map((it): DeclarationTarget => ({
    path: doc.path,
    range: it.selection_range,
    name: it.name,
    kind: it.kind,
  }));
}

/** Methods named `name` anywhere in `items`; jdtls names them with their parameters (`run(String)`). */
export function outlineMethods(items: readonly OutlineItem[], name: string): OutlineItem[] {
  const out: OutlineItem[] = [];
  const walk = (list: readonly OutlineItem[]) => {
    for (const it of list) {
      if (it.kind === "method" && it.name.split("(")[0]!.trim() === name) out.push(it);
      walk(it.children);
    }
  };
  walk(items);
  return out;
}

/** A C-family member must come from its receiver's type, not a project-wide bare-name lookup. */
async function onMemberName(doc: EditorDocContext, pos: Pos): Promise<boolean> {
  const at = await structure.nodeAt(doc.doc, { start: pos, end: pos }).catch(() => null);
  return at?.node.kind === "field_identifier" || at?.node.kind === "property_identifier";
}

/**
 * Go to Implementation targets for Python from the IDE's inheritance graph: its servers
 * declare no type hierarchy and analyse one root, so the graph also knows the attached
 * dependency project's implementations.
 */
async function pythonImplementations(doc: EditorDocContext, pos: Pos): Promise<DeclarationTarget[]> {
  if (doc.language !== "python") return [];
  const outline = (path: string) =>
    path === doc.path
      ? lspRequest(() => commands.docOutline(doc.doc))
      : isPythonPath(path) && !editorsFor(path).length
        ? lspRequest(() => commands.docPythonOutlineAt(path))
        : withDocument(path, (d) => lspRequest(() => commands.docOutline(d)));
  const hierarchy = await projectPythonHierarchy().catch(() => null);
  if (!hierarchy) return [];
  return pythonImplementationTargets(hierarchy, doc.path, pos, outline).catch(() => []);
}

/**
 * Asks for the declaration at `offset`, dropping the target under the caret. Called when Go to
 * Implementation finds nothing: the jump then ends on the declaration, as in IDEA.
 */
async function implementationFallbackTargets(
  view: EditorView,
  offset: number,
  path: string,
  pos: Pos,
): Promise<readonly DeclarationTarget[]> {
  const declaration = await requestNavigation(view, offset, "definition", true).catch(() => []);
  const targets = declaration.filter((l) => !isSelfTarget([l], path, pos));
  const doc = docOf(view);
  if (!doc || !CLANGD_LANGUAGES.has(doc.language)) return targets;
  // A header target can be a declaration, not an implementation: a `static inline`
  // function is implemented in a header, and clangd may answer its prototype anyway.
  const headerTargets = targets.length > 0 && targets.every((l) => C_HEADER.test(l.path));
  if (targets.length && !headerTargets) return targets;
  // Without a compilation database clangd only sees this header. Look the name up in the
  // project index for a definition; never offer another header declaration.
  const name = nameAt(view, offset) ?? (offset > 0 ? nameAt(view, offset - 1) : null);
  if (!name) return targets;
  const indexed = await projectIndexDefinitions(path, name, "call", true).catch(() => []);
  const definitions = implementationDefinitions(indexed.filter((l) => !isSelfTarget([l], path, pos)));
  // The server's own target already carries a body (a static inline definition): keep it.
  const targetDefinitions = definitions.filter((l) =>
    targets.some((t) => t.path === l.path && t.range.start.line === l.range.start.line),
  );
  if (targetDefinitions.length) return targetDefinitions;
  // A `static inline` function is implemented by the header itself, which wins over a
  // same-named function in a source file.
  const headers = definitions.filter((l) => C_HEADER.test(l.path));
  const related = onePerFile(relatedHeaderDefinitions(path, targets, headers));
  if (related.length) return related;
  // No server answer and no stem counterpart: the header the file includes is the one the
  // compiler sees (`<linux/compat.h>` for `net/core/sock.c`), not an arch's copy.
  const includes = includeNames(view.state.doc);
  const included = onePerFile(headers.filter((l) => fromIncludedHeader(l.path, includes)));
  if (included.length) return included;
  // The caret's own header names the source that implements it: its stem picks that source
  // among same-name definitions elsewhere instead of turning the jump into a chooser.
  const sources = definitions.filter((l) => !C_HEADER.test(l.path));
  if (sources.length) return C_HEADER.test(path) ? counterpartSources(path, sources) : sources;
  const others = onePerFile(headers);
  return others.length ? others : targets;
}

/** Whether `line` (0-based) of `text` is an import statement. */
function isImportLine(text: Text, line: number): boolean {
  return line < text.lines && /^\s*(from|import)\s/.test(text.line(line + 1).text);
}

/**
 * The declaration of a name this file imports, from the project index. A server that analyses
 * only its own root answers the import statement instead, and an attached dependency project
 * is outside that root — the import names the module the declaration lives in.
 */
async function importedDeclarationTargets(
  view: EditorView,
  doc: EditorDocContext,
  name: string,
): Promise<DeclarationTarget[]> {
  const binding = importBindings(view.state.doc.toString().split("\n")).get(name);
  if (!binding) return [];
  const module = await moduleFile(doc, binding.module).catch(() => null);
  if (!module) return [];
  const found = await indexDefinitions(doc.path, binding.name).catch(() => []);
  const inModule = found.filter((t) => t.path === module.path);
  return inModule.length ? inModule : [module];
}

/** Replaces a server answer that is only this file's import line with the declaration it binds. */
async function withImportedDeclaration(
  view: EditorView,
  doc: EditorDocContext,
  offset: number,
  locs: DeclarationTarget[],
): Promise<DeclarationTarget[]> {
  const only = locs[0];
  if (locs.length !== 1 || !only || only.path !== doc.path || !isImportLine(view.state.doc, only.range.start.line))
    return locs;
  // A caret placed on the import itself already has an answer: the module (or the submodule)
  // the statement names, handled below.
  if (importedModulePath(view, offset)) return locs;
  const name = nameAt(view, offset);
  const resolved = name ? await importedDeclarationTargets(view, doc, name) : [];
  return resolved.length ? resolved : locs;
}

/** What follows a type in a declaration (`Svc svc`, `List<Svc> all`, `Svc[] all`): the declared name. */
const DECLARED_AFTER_TYPE = /^(?:\s*[<,][^()=;]*>)?[>[\]\s]*\s(?!(?:as|extends|implements|in|instanceof)\b)[A-Za-z_$]/;

/**
 * groovy-language-server doesn't read Java sources, so a class declared in one has no answer; and
 * the type in `Svc svc` is answered with the field itself. Both mean the class.
 */
async function withGroovyClass(
  view: EditorView,
  doc: EditorDocContext,
  offset: number,
  locs: DeclarationTarget[],
): Promise<DeclarationTarget[]> {
  const pos = offsetToPos(view.state.doc, offset);
  const word = navigationWord(view, offset);
  if (!word || !locs.every((l) => isSelfTarget([l], doc.path, pos))) return locs;
  const line = view.state.doc.lineAt(word.to);
  if (locs.length && !DECLARED_AFTER_TYPE.test(line.text.slice(word.to - line.from))) return locs;
  const name = view.state.sliceDoc(word.from, word.to);
  const classes = await importedClassDefinitions(doc.path, view.state.doc, name).catch(() => []);
  if (classes.length || !locs.length) return classes;
  const types = await requestNavigation(view, offset, "typeDefinition").catch(() => []);
  return types.length ? types : locs;
}

/**
 * Vue's server answers a component tag with the file's `components: { X }` entry, that entry with
 * the import binding, and only the binding with the component's file. ⌘-click on the tag opens the
 * component, so same-file answers are followed (a few hops) to the first targets in another file;
 * without any, an explicit local `.vue` import at the caret or a visited target opens its file,
 * otherwise the server's answer stays.
 */
async function throughLocalAliases(
  view: EditorView,
  doc: EditorDocContext,
  offset: number,
  locs: DeclarationTarget[],
): Promise<DeclarationTarget[]> {
  if (locs.some((l) => l.path !== doc.path)) return locs;
  const text = view.state.doc;
  const seen = new Set<number>([offset]);
  let current: readonly DeclarationTarget[] = locs;
  for (let hop = 0; hop < 3 && current.length; hop++) {
    const next: DeclarationTarget[] = [];
    for (const target of current) {
      const at = rangeToOffsets(text, target.range).from;
      if (seen.has(at)) continue;
      seen.add(at);
      // oxlint-disable-next-line no-await-in-loop -- each hop asks about the previous answer
      next.push(...(await requestNavigation(view, at, "definition").catch(() => [])));
      if (view.state.doc !== text) return locs;
    }
    const elsewhere = next.filter((l) => l.path !== doc.path);
    if (elsewhere.length) return dedupeLocations(elsewhere);
    current = next;
  }
  // Without a paths mapping the server can point back to the import binding itself.
  const target = await localVueImport(view, doc.path, seen);
  return target && view.state.doc === text ? [target] : locs;
}

/**
 * Vue 2's Options API: the server may find nothing for a component tag, which Volar maps through
 * the type of `components: { … }`, though that registration resolves. Start from it then.
 */
function componentRegistrationTarget(view: EditorView, doc: EditorDocContext, offset: number): DeclarationTarget[] {
  const text = view.state.doc.toString();
  const tag = tagNameAt(text, offset);
  const at = tag && componentRegistration(text, tag.name);
  return at ? [{ path: doc.path, range: offsetsToRange(view.state.doc, at.from, at.to) }] : [];
}

/**
 * Vue 2 global registration: `Vue.component(tag, Component)` — in this file or any project
 * script (`main.js`, a Vue plugin's `install()`) — answers a tag the local
 * `components: { … }` and the server both miss. The registration's second argument is the
 * binding the component is imported as.
 */
async function globalComponentTargets(
  view: EditorView,
  doc: EditorDocContext,
  offset: number,
): Promise<DeclarationTarget[]> {
  const text = view.state.doc.toString();
  const tag = tagNameAt(text, offset);
  if (!tag) return [];
  // Registered in this file (`main.js` itself): its own import names the component.
  const own = globalComponentRegistration(text, tag.name);
  const ownTarget = own && (await importedComponentTarget(doc.path, text, own.binding));
  if (ownTarget) return [ownTarget];
  for (const found of await projectGlobalRegistrations(doc.path, tag.name)) {
    // oxlint-disable-next-line no-await-in-loop -- in order: the first registration that resolves wins
    const target = await importedComponentTarget(found.path, found.text, found.binding);
    if (target) return [target];
  }
  return [];
}

/** Files where a global `Vue.component(…)` appears, with the tag's registration binding. */
async function projectGlobalRegistrations(
  path: string,
  tag: string,
): Promise<Array<{ path: string; text: string; binding: string }>> {
  const request = nextRequestId();
  const files = new Set<string>();
  try {
    await streamSearch(
      request,
      {
        pattern: "Vue.component",
        isRegex: false,
        caseSensitive: true,
        wholeWord: false,
        include: ["*.js", "*.mjs", "*.cjs", "*.ts", "*.mts", "*.cts", "*.jsx", "*.tsx", "*.vue"],
        exclude: [],
        scope: { kind: "project" },
        maxMatches: 100,
        skipLargeFiles: true,
      },
      (f) => files.add(f.path),
    );
  } catch {
    return [];
  }
  cancelRequest(request);
  const candidates = [...files].filter((p) => p !== path).slice(0, 10);
  const texts = await call(commands.fsReadTexts(candidates)).catch(() => null);
  const found: Array<{ path: string; text: string; binding: string }> = [];
  candidates.forEach((p, i) => {
    const text = texts?.[i];
    const registration = text ? globalComponentRegistration(text, tag) : null;
    if (text && registration) found.push({ path: p, text, binding: registration.binding });
  });
  return found;
}

/** The component file the import binding `binding` of `text` (at `path`) names. */
async function importedComponentTarget(path: string, text: string, binding: string): Promise<DeclarationTarget | null> {
  const specifier = importSpecifier(text, binding);
  const file = specifier && (await resolveComponentFile(path, specifier));
  const start = { line: 0, col: 0 };
  return file ? { path: file, range: { start, end: start } } : null;
}

/** The module specifier `binding` is imported from in `text`, if it is. */
function importSpecifier(text: string, binding: string): string | null {
  return new RegExp(`\\bimport\\s+${binding}\\s+from\\s*(['"])([^'"]+)\\1`).exec(text)?.[2] ?? null;
}

/** Whether `offset` is on `{ name }` in an object literal, which reads the variable as well as naming the property. */
function onShorthandProperty(state: EditorState, offset: number): boolean {
  return ([1, -1] as const).some((side) => {
    const key = syntaxTree(state).resolveInner(offset, side);
    return (
      key.name === "PropertyDefinition" &&
      !key.nextSibling &&
      key.parent?.name === "Property" &&
      key.parent.parent?.name === "ObjectExpression"
    );
  });
}

/** Only a default binding or its explicit local .vue path can name the component file. */
function localVueSpecifier(view: EditorView, offsets: Set<number>): string | null {
  const { state } = view;
  const tree = syntaxTree(state);
  for (const at of offsets) {
    const node = tree.resolveInner(at, 1);
    const decl = node.parent;
    if (decl?.name !== "ImportDeclaration" || !decl.getChild("VariableDefinition")) continue;
    if (node.name !== "VariableDefinition" && node.name !== "String") continue;
    const source = decl.getChild("String");
    if (!source) continue;
    return state.sliceDoc(source.from + 1, source.to - 1);
  }
  return null;
}

async function localVueImport(view: EditorView, path: string, offsets: Set<number>): Promise<DeclarationTarget | null> {
  const specifier = localVueSpecifier(view, offsets);
  if (!specifier?.endsWith(".vue")) return null;
  let file: string | null;
  if (specifier.startsWith("@/")) {
    const root = useProject.getState().project?.root;
    if (!root) return null;
    file = `${root}/src/${specifier.slice(2)}`;
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    file = await call(commands.fsResolveReference(path, specifier)).catch(() => null);
  } else return null;
  if (!file || file === path) return null;
  const probe = await call(commands.fsProbe(file)).catch(() => null);
  if (!probe || probe.tooLarge || probe.binary) return null;
  const start = { line: 0, col: 0 };
  return { path: file, range: { start, end: start } };
}

/** The project file a component import names relative to the importing `path`; `@/` is its `src`. */
async function resolveComponentFile(path: string, specifier: string): Promise<string | null> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const root = useProject.getState().project?.root ?? "";
  const base = specifier.startsWith("@/") && root ? `${root}/src/${specifier.slice(2)}` : `${dir}/${specifier}`;
  const stem = base.replace(/\.(vue|jsx?|tsx?)$/, "");
  for (const candidate of [
    base,
    `${stem}.vue`,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.js`,
    `${stem}.jsx`,
    `${stem}/index.vue`,
    `${stem}/index.ts`,
    `${stem}/index.js`,
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- the first candidate that exists wins
    const probe = await call(commands.fsProbe(candidate)).catch(() => null);
    if (probe && !probe.tooLarge) return candidate;
  }
  return null;
}

/** `more` after `first`, without a target whose declaration line is already there. */
function mergeTargets(first: readonly DeclarationTarget[], more: readonly DeclarationTarget[]): DeclarationTarget[] {
  return dedupeLocations([
    ...first,
    ...more.filter((m) => !first.some((f) => f.path === m.path && f.range.start.line === m.range.start.line)),
  ]);
}

async function gotoResolved(
  view: EditorView,
  kind: GotoKind,
  offset: number,
  superseded: () => boolean,
  done: () => void,
) {
  if (kind === "definition" || kind === "declaration") {
    // More than one feature can attach a definition provider to the same file (the
    // MyBatis SQL support and the Maven POM navigator both see XML). Providers decline
    // positions they do not own, so try every one instead of letting the first false
    // result hide the real target.
    const own = contributedAtAll<ContributedDefinition>(view.state, CONTRIBUTED_DEFINITION, offset);
    const anyHandled = async (index: number): Promise<boolean> => {
      if (index >= own.length) return false;
      return (await own[index]!(view, offset, superseded)) || (!superseded() && anyHandled(index + 1));
    };
    if (await anyHandled(0)) return;
    if (languageSemantics(docOf(view)?.language)?.constructAt?.(view.state, offset)) {
      const { showPhpConstructDocumentation } = await loadHover();
      if (!superseded()) showPhpConstructDocumentation(view, offset);
      return;
    }
    const before = view.state.doc;
    const plugin = await contributedNavigation(view, offset).catch(() => null);
    if (view.state.doc !== before || superseded()) return;
    // ⌘B on a declaration shows its usages, also when a plugin links the name elsewhere (a
    // MyBatis mapper method to its XML statement).
    if (plugin && !(kind === "definition" && (await onDeclarationName(view, offset)))) {
      if (superseded()) return;
      if (plugin.targets.length === 1) await navigateTo(plugin.targets[0]!);
      else {
        const items = await locationItems(plugin.targets);
        if (superseded()) return;
        openPopup({
          kind: "list",
          anchor: caretAnchor(view, offset),
          title: tx`Choose Declaration`,
          items,
          pin: pinToFind(view.state.sliceDoc(plugin.from, plugin.to), plugin.targets),
        });
      }
      return;
    }
  }
  const doc = docOf(view);
  if (!doc) return;
  const pos = offsetToPos(view.state.doc, offset);
  let locs: DeclarationTarget[];
  let fromSyntax = false;
  let syntaxNote = SYNTAX_NOTE;
  const declaration = kind === "definition" || kind === "declaration";
  // A package segment of a Java `package` / `import` line or `module-info` directive: select in the Project view.
  const javaPackage = declaration && doc.language === "java" ? javaPackageAt(view, offset) : null;
  if (javaPackage) {
    const dir = await javaPackageDir(view, doc.path, javaPackage);
    if (superseded()) return;
    if (dir) {
      void executeAction("navigate.selectInProjectView", dir);
      return;
    }
  }
  // `requires` / `exports ... to` / `opens ... to` in module-info.java: open the module's descriptor.
  const javaModule = declaration && doc.language === "java" ? javaModuleNameAt(view, offset) : null;
  if (javaModule) {
    const target = await javaModuleTarget(javaModule.name, doc.path);
    if (superseded()) return;
    if (target) {
      if (target.select) void executeAction("navigate.selectInProjectView", target.path);
      else if (target.line === undefined) await openCodeLocation(target.path);
      else await openCodeLocation(target.path, { line: target.line, col: 0 });
      return;
    }
  }
  // `uses` / `provides ... with` in module-info.java: open the service type's declaration.
  const javaServiceType = declaration && doc.language === "java" ? javaServiceTypeAt(view, offset) : null;
  if (javaServiceType) {
    const target = await javaServiceTypeTarget(view, doc.path, javaServiceType);
    if (superseded()) return;
    if (target) {
      if (target.line === undefined) await openCodeLocation(target.path);
      else await openCodeLocation(target.path, { line: target.line, col: target.col ?? 0 });
      return;
    }
  }
  // A segment of an import path names a file — possibly in a dependency project, which
  // neither the single-root server nor the name index resolves.
  const moduleName = declaration ? importModuleName(view, doc, offset) : null;
  if (moduleName) {
    const module = await moduleFile(doc, moduleName).catch(() => null);
    if (module) {
      await navigateTo(module);
      return;
    }
  }
  // `var(--x)`: the server only knows this stylesheet's declarations; list the project's.
  if (declaration && STYLESHEETS.has(doc.language)) {
    const line = view.state.doc.lineAt(offset);
    if (cssVariableAt(line.text, offset - line.from) && (await gotoWebReference(view, doc, pos, offset, superseded)))
      return;
  }
  // A Sass function, mixin or variable of another file: the server knows this file's only.
  const sass = declaration ? await sassDeclaration(view, offset) : null;
  if (superseded()) return;
  if (sass) {
    await navigateTo(sass.location);
    return;
  }
  // Python: its servers have no type hierarchy and see one root, so the IDE's inheritance
  // graph answers implementations too (merged with the server's, not replacing them).
  const graphTargets = kind === "implementation" ? pythonImplementations(doc, pos) : null;
  let serverDown = false;
  let streamed: ReturnType<typeof streamedImplementations> | null = null;
  try {
    const stream = kind === "implementation" ? streamedImplementations(view, offset, done, superseded) : null;
    streamed = stream;
    const request = stream ? () => stream.request(doc.doc, pos) : () => requestNavigation(view, offset, kind, true);
    locs = dedupeLocations(await gotoAfterEdits(view, request, superseded));
  } catch (e) {
    // The chooser shows the first ones: closing it cancelled the search, or the rest failed.
    if (streamed && (await streamed.opened())) {
      await streamed.complete(graphTargets ? await graphTargets : []);
      return;
    }
    if (superseded()) return;
    // Python: the graph answers implementations the server cannot (no type hierarchy).
    const graph = graphTargets ? await graphTargets : [];
    if (superseded()) return;
    if (graph.length) locs = graph;
    else if (kind === "implementation" && !isCancelled(e) && !isUnavailable(e)) {
      // Some servers fail the request instead of answering empty (gopls: "no interfaces
      // implemented by this method"). Treat that as a search that found nothing, not a broken server.
      const declarationTargets = await implementationFallbackTargets(view, offset, doc.path, pos);
      if (superseded()) return;
      if (!declarationTargets.length) {
        reportLspError(view, e, true);
        return;
      }
      locs = dedupeLocations(declarationTargets);
    } else if (isCancelled(e) || !declaration) {
      reportLspError(view, e, true);
      return;
    } else {
      // Web references and links need no server.
      if (
        (await gotoWebReference(view, doc, pos, offset, superseded)) ||
        (await followReferenceAt(view, doc, offset, superseded))
      )
        return;
      serverDown = isUnavailable(e);
      // Dumb mode: the server is not ready / failing — answer from the syntax tree.
      // An import path is not a name to look up: only its file matters.
      const fb = moduleName || javaPackage ? null : await gotoFallback(view, doc, pos);
      if (superseded()) return;
      if (!fb) {
        reportLspError(view, e, true);
        return;
      }
      locs = fb;
      fromSyntax = true;
    }
  }
  // A server that only sees its own root answers the import statement for a name it cannot
  // resolve; the import names the module that declares it, also in an attached project.
  if (declaration && doc.language === "python") locs = await withImportedDeclaration(view, doc, offset, locs);
  if (declaration && doc.language === "groovy" && !fromSyntax) locs = await withGroovyClass(view, doc, offset, locs);
  if (declaration && doc.language === "vue") {
    if (!locs.length && !fromSyntax) locs = componentRegistrationTarget(view, doc, offset);
    if (!locs.length) locs = await globalComponentTargets(view, doc, offset);
    locs = await throughLocalAliases(view, doc, offset, locs);
  }
  if (graphTargets) locs = mergeTargets(locs, await graphTargets);
  if (streamed && (await streamed.opened())) {
    await streamed.complete(locs);
    return;
  }
  if (superseded()) return;
  // Outside `gotoAfterEdits`, whose retries would repeat the extra request.
  if (!locs.length && kind === "implementation" && !serverDown) {
    const declarationTargets = await implementationFallbackTargets(view, offset, doc.path, pos);
    if (superseded()) return;
    locs = dedupeLocations(declarationTargets);
    if (declarationTargets.some((target) => target.name && target.kind)) {
      fromSyntax = true;
      syntaxNote = CLANGD_SYNTAX_NOTE;
    }
  }
  // Without a compilation database clangd may not resolve nested #include files. Its empty
  // answer is not authoritative for these languages; the project index still has the local
  // declarations. An implicit C declaration can also point at the call itself: replace that
  // pseudo target only when syntax and the index provide a real target elsewhere.
  if (declaration && !fromSyntax && CLANGD_LANGUAGES.has(doc.language)) {
    const selfTargets = locs.length > 0 && locs.every((l) => isSelfTarget([l], doc.path, pos));
    if (!locs.length || (selfTargets && (await onCallName(doc, pos)))) {
      const fallback = await gotoFallback(view, doc, pos, false);
      if (fallback?.length) {
        if (!locs.length) {
          locs = fallback;
          fromSyntax = true;
          syntaxNote = CLANGD_SYNTAX_NOTE;
        } else {
          const elsewhere = fallback.filter((l) => !isSelfTarget([l], doc.path, pos));
          if (elsewhere.length) {
            locs = elsewhere;
            fromSyntax = true;
            syntaxNote = CLANGD_SYNTAX_NOTE;
          }
        }
      }
    }
    if (superseded()) return;
  }
  if (!locs.length) {
    // The server has no definition here: a link (`href`, `#include`, Markdown) or a file path.
    if (
      declaration &&
      !fromSyntax &&
      ((await gotoWebReference(view, doc, pos, offset, superseded)) ||
        (await followReferenceAt(view, doc, offset, superseded)))
    )
      return;
    if (superseded()) return;
    // A property key in a string literal (`getProperty("a.b")`, Spring's `${a.b}`): IDEA resolves it
    // to the key in the project's `.properties` (and for a placeholder `application.yml`).
    const propertyKey =
      declaration && !fromSyntax && (doc.language === "java" || doc.language === "kotlin")
        ? propertyKeyAt(view.state.doc.lineAt(offset).text, offset - view.state.doc.lineAt(offset).from)
        : null;
    if (propertyKey) {
      const keys = await propertyKeyTargets(propertyKey);
      if (superseded()) return;
      if (keys.length === 1) {
        await navigateTo(keys[0]!);
        return;
      }
      if (keys.length > 1) {
        openPopup({
          kind: "list",
          anchor: caretAnchor(view, offset),
          title: chooserTitle(kind, propertyKey.key, keys.length),
          items: await locationItems(keys),
          pin: pinToFind(propertyKey.key, keys),
        });
        return;
      }
    }
    // ⌘B on a declaration's own name shows its usages also when the server has no definition
    // there instead of answering the declaration itself (kotlin-language-server).
    if (kind === "definition" && !fromSyntax && (await onDeclarationName(view, offset))) {
      if (superseded()) return;
      if (!(await showUsagesInstead(done))) showHint(view, "No usages found");
      return;
    }
    // The server only resolves what it sees: answer from the project index, which also
    // covers attached dependency projects (an unresolved import into them). Never for a
    // module path or a Java package: a segment is not a symbol name. A C-family member needs
    // its receiver's type, so a bare-name dependency lookup would be a guess here too.
    const clangMember =
      declaration && !fromSyntax && CLANGD_LANGUAGES.has(doc.language) && (await onMemberName(doc, pos));
    if (superseded()) return;
    if (declaration && !fromSyntax && !moduleName && !javaPackage && !clangMember) {
      const name = nameAt(view, offset);
      let targets = await unqualifiedCallTargets(view, doc, offset);
      if (superseded()) return;
      if (!targets.length && name) targets = await indexDefinitions(doc.path, name).catch(() => []);
      if (targets.length) {
        if (isSelfTarget(targets, doc.path, pos)) {
          if (!(await showUsagesInstead(done))) showHint(view, "No usages found");
          return;
        }
        if (targets.length === 1) {
          await navigateTo(targets[0]!);
          return;
        }
        openPopup({
          kind: "list",
          anchor: caretAnchor(view, offset),
          title: chooserTitle(kind, name, targets.length),
          items: await locationItems(targets),
          pin: pinToFind(name ?? "", targets),
        });
        return;
      }
    }
    if (declaration && !fromSyntax && !doc.virtual && STRING_KEY_LANGUAGES.has(doc.language)) {
      const keys = await stringKeyTargets(doc.doc, pos, superseded);
      if (superseded()) return;
      if (keys?.targets.length === 1 && !keys.limitHit) {
        await navigateWithNote(keys.targets[0]!, NAME_MATCH_NOTE);
        return;
      }
      if (keys) {
        const items = await locationItems(keys.targets);
        if (superseded()) return;
        const count = keys.targets.length;
        openPopup({
          kind: "list",
          anchor: caretAnchor(view, offset),
          title: chooserTitle(kind, keys.name, keys.limitHit ? `${count}+` : count, true),
          items,
          pin: pinToFind(keys.name, keys.targets),
        });
        return;
      }
    }
    // IDEA stays quiet on a keyword with no declaration; other words and operators still report it.
    if (!isKeywordAt(view, offset)) {
      // The server only checks this file's syntax: say why instead of just "not found".
      const reason = serverDown ? null : outsideProjectReason(doc.path);
      showHint(
        view,
        serverDown
          ? `${NOT_FOUND[kind]}: no language server is running for this file`
          : reason
            ? `${tx(NOT_FOUND[kind])}. ${tx(reason)}`
            : NOT_FOUND[kind],
      );
    }
    return;
  }
  // TypeScript answers `{ name }` with the variable and, when the object's type is inferred from it
  // (Vue's `setup`), with the property itself. The variable is what the caret is on.
  if (declaration && onShorthandProperty(view.state, offset)) {
    const elsewhere = locs.filter((l) => !isSelfTarget([l], doc.path, pos));
    if (elsewhere.length) locs = elsewhere;
  }
  // IDEA: ⌘B on a declaration shows its usages — also when a plugin adds targets of its own,
  // such as a MyBatis mapper method's XML statement (#1745), which its gutter icon still reaches.
  if (kind === "definition" && locs.some((l) => isSelfTarget([l], doc.path, pos))) {
    // An imported name is not the declaration it means: when the server points at the import
    // itself (it analyses one root and cannot see the dependency project), the import names
    // the module the declaration lives in. Prefer that module — the bare name alone matches
    // unrelated declarations of the same name in other roots.
    const modulePath = importedModulePath(view, offset);
    const name = modulePath ? importedDeclarationName(view, offset) : null;
    let others: DeclarationTarget[] = [];
    if (name && modulePath) {
      // An imported name can be a submodule itself (`from a import b` → a/b.py).
      const submodule = await moduleFile(doc, joinModulePath(modulePath, name)).catch(() => null);
      if (submodule) {
        others = [submodule];
      } else {
        const file = await moduleFile(doc, modulePath).catch(() => null);
        if (file) {
          const defs = await indexDefinitions(doc.path, name).catch(() => []);
          others = defs.filter((t) => t.path === file.path);
          if (!others.length) others = [file];
        }
      }
    }
    if (!others.length && name) {
      const targets = await indexDefinitions(doc.path, name).catch(() => []);
      others = targets.filter((t) => !(t.path === doc.path && rangeContains(t.range, pos)));
    }
    if (others.length === 1) {
      await navigateTo(others[0]!);
      return;
    }
    if (others.length > 1) {
      openPopup({
        kind: "list",
        anchor: caretAnchor(view, offset),
        title: chooserTitle(kind, name, others.length),
        items: await locationItems(others),
        pin: pinToFind(name ?? "", others),
      });
      return;
    }
    if (!(await showUsagesInstead(done)) && !superseded()) showHint(view, "No usages found");
    return;
  }
  if (locs.length === 1) {
    if (fromSyntax) await navigateWithNote(locs[0]!, syntaxNote);
    else await navigateTo(locs[0]!);
    return;
  }
  const name = nameAt(view, offset);
  const items = await locationItems(locs, kind === "implementation");
  if (superseded()) return;
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, offset),
    targetKind: declaration ? "declaration" : kind,
    title: chooserTitle(kind, name, locs.length, fromSyntax),
    items,
    pin: pinToFind(name ?? "", locs),
  });
}

/**
 * Opens `target` and shows `note` in its editor, once that applied the navigation's selection
 * (which dismisses hints), unless another go-to gesture started. The editor navigated from may
 * be gone by then.
 */
async function navigateWithNote(target: Location, note: string) {
  const gesture = lastGesture();
  await navigateTo(target);
  setTimeout(() => {
    if (lastGesture() !== gesture) return;
    const view = activeEditor()?.view;
    if (view) showHint(view, note, { timeout: 2500 });
  }, 150);
}

const WEB_LANGUAGES = new Set(["html", "jinja-html", "gohtml", "css", "scss", "less", "vue", "svelte"]);

const WEB_SIGIL: Record<WebReferenceKind, string> = { class: ".", id: "#", anchor: "#", cssVariable: "" };

/**
 * `class` / `id` attributes to their CSS selectors, `href="#x"` to the element,
 * `var(--x)` to its declarations (no language server resolves these); false
 * when there is no such reference at `pos`.
 */
async function gotoWebReference(
  view: EditorView,
  doc: EditorDocContext,
  pos: Pos,
  offset: number,
  superseded: () => boolean,
): Promise<boolean> {
  if (!WEB_LANGUAGES.has(doc.language) || doc.virtual) return false;
  let found;
  try {
    await whenSynced(view);
    found = await lspRequest(() => commands.webGoto(doc.doc, pos));
  } catch (e) {
    console.debug("[web] goto", e);
    return false;
  }
  if (superseded()) return true;
  if (!found) return false;
  const { reference, targets } = found;
  const label = `${WEB_SIGIL[reference.kind]}${reference.name}`;
  if (!targets.length) showHint(view, `Cannot find declaration of '${label}'`);
  else if (targets.length === 1) await navigateTo(targets[0]!);
  else {
    const items = await locationItems(targets);
    if (superseded()) return true;
    openPopup({
      kind: "list",
      anchor: caretAnchor(view, offset),
      title: tx`Choose Declaration of '${label}' (${targets.length} found)`,
      items,
      pin: pinToFind(label, targets),
    });
  }
  return true;
}

/** Follows the link, URL or file path at `offset`; false when there is none. */
async function followReferenceAt(
  view: EditorView,
  doc: EditorDocContext,
  offset: number,
  superseded: () => boolean,
): Promise<boolean> {
  const ref = await referenceAt(view, doc, offset);
  if (superseded()) return true;
  if (!ref) return false;
  try {
    if (ref.kind === "file" && ref.path === doc.path && ref.fragment) {
      const text = view.state.doc;
      const target = await fragmentOffset(text.toString(), doc.path, ref.fragment);
      if (view.state.doc !== text || superseded()) return true;
      if (target !== null) {
        view.dispatch({ selection: EditorSelection.cursor(target), effects: EditorView.scrollIntoView(target) });
        view.focus();
        return true;
      }
    }
    await followReference(ref);
  } catch (e) {
    if (!superseded()) showHint(view, e instanceof Error ? e.message : String(e), { tone: "error" });
  }
  return true;
}

/** Declaration targets from the structure service; null when it cannot answer for this file. */
async function gotoFallback(
  view: EditorView,
  doc: EditorDocContext,
  pos: Pos,
  allowMember = true,
): Promise<DeclarationTarget[] | null> {
  try {
    await whenSynced(view);
    const text = view.state.doc;
    const fb = await declarationFallback(doc, text, pos, undefined, allowMember);
    return fb.kind === "unsupported" ? null : fb.targets;
  } catch (e) {
    console.debug("[syntax] declaration fallback", e);
    return null;
  }
}

/**
 * The module path up to the caret's segment — `a.b` for `a.b.c` with the caret on `b`, with
 * the leading dots of a relative import — or null when the caret is not on a module path
 * (an imported name is not a path). Read from the line text: a segment names a file whether
 * or not a syntax tree is available.
 */
function importModuleName(view: EditorView, doc: EditorDocContext, offset: number): string | null {
  if (doc.virtual) return null;
  const line = view.state.doc.lineAt(offset);
  const col = offset - line.from;
  const prefixTo = (path: string, at: number) => {
    const cut = Math.min(Math.max(0, col - at), path.length);
    let end = cut;
    while (end < path.length && path[end] !== ".") end++;
    return path.slice(0, end);
  };
  const from = /^\s*from\s+(\.*[\w.]*)\s+import\b/.exec(line.text);
  if (from?.[1]) {
    const at = line.text.indexOf(from[1], from.index);
    if (col >= at && col <= at + from[1].length) return prefixTo(from[1], at) || null;
  }
  const plain = /^\s*import\s+([\w.]+)/.exec(line.text);
  if (plain?.[1]) {
    const at = line.text.indexOf(plain[1], plain.index);
    if (col >= at && col <= at + plain[1].length) return prefixTo(plain[1], at) || null;
  }
  return null;
}

/** The file a dotted module path names, in the roots the document may navigate into. */
async function moduleFile(doc: EditorDocContext, name: string): Promise<DeclarationTarget | null> {
  const path = await lspRequest(() => commands.navResolveModule(name, doc.path)).catch(() => null);
  return path ? { path, range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } } } : null;
}

/**
 * The full module path an import binds names from — `a.b` of `from a.b import c` (with the
 * relative dots), or the dotted path of a plain `import`. Reads through a parenthesised
 * `from … import (…)` so a caret on a listed name finds its module. Null off an import.
 */
function importedModulePath(view: EditorView, offset: number): string | null {
  const doc = view.state.doc;
  let line = doc.lineAt(offset);
  for (let hops = 0; ; hops++) {
    const from = /^\s*from\s+(\.*[\w.]*)\s+import\b/.exec(line.text);
    if (from?.[1]) return from[1];
    const plain = /^\s*import\s+([\w.]+)(?:\s+as\s+\w+)?\s*(?:#.*)?$/.exec(line.text);
    if (plain?.[1]) return plain[1];
    if (line.number === 1 || hops > 20) return null;
    const prev = doc.line(line.number - 1);
    // A listed name continues an import above; anything else does not.
    if (!/[,(]\s*$/.test(prev.text) || !/^[\w*,\s()]*$/.test(line.text)) return null;
    line = prev;
  }
}

/** The name an import binds at the caret — the original when the caret is on its alias. */
function importedDeclarationName(view: EditorView, offset: number): string | null {
  const word = navigationWord(view, offset);
  if (!word) return null;
  const text = view.state.sliceDoc(word.from, word.to);
  const alias = new RegExp(`(\\w+)\\s+as\\s+${text}\\b`).exec(view.state.doc.lineAt(offset).text);
  return alias?.[1] ?? text;
}

/** `from . import x` joins as `.x`; `from a.b import c` as `a.b.c`. */
function joinModulePath(module: string, name: string): string {
  return module.endsWith(".") ? `${module}${name}` : `${module}.${name}`;
}

// ---------------------------------------------------------------------------
// ⌘-hover link + ⌘-click

type NavInfo = NonNullable<ReturnType<typeof declarationSummary>>;

interface LinkState {
  from: number;
  to: number;
  /** Brief declaration info shown above the underlined element (IDEA's ⌘-hover tooltip). */
  info: NavInfo | null;
}

const setLink = StateEffect.define<LinkState | null>();
const linkMark = Decoration.mark({ class: "cm-lsp-link" });

const linkField = StateField.define<LinkState | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setLink)) return e.value;
    return tr.docChanged ? null : value;
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => (v ? Decoration.set([linkMark.range(v.from, v.to)]) : Decoration.none)),
    showTooltip.from(f, (v): Tooltip | null => {
      const info = v?.info;
      if (!v || !info) return null;
      return {
        pos: v.from,
        above: true,
        arrow: true,
        create: (view) => {
          const dom = document.createElement("div");
          dom.className = "cm-lsp-hover cm-lsp-nav-info";
          if ("code" in info)
            dom.appendChild(renderCode(info.code, info.language ?? docOf(view)?.uiMode ?? null, "cm-lsp-code"));
          else dom.textContent = info.text;
          return { dom };
        },
      };
    }),
  ],
});

/** What ⌘-hover underlines: a whole link, URL or path (always navigable), else the word. */
function linkAt(view: EditorView, x: number, y: number): { from: number; to: number; link: boolean } | null {
  const pos = view.posAtCoords({ x, y }, false);
  if (pos == null) return null;
  const links = knownLinks(view);
  const ref = links && linkReference(view.state.doc, links, pos, docOf(view)?.path ?? "");
  if (ref) return { from: ref.from, to: ref.to, link: true };
  // A reference a contributed definition reads (a class name in Spring XML) is no path to guess at.
  for (const definition of contributedAtAll<ContributedDefinition>(view.state, CONTRIBUTED_DEFINITION, pos)) {
    const own = definition.referenceAt?.(view.state, pos);
    if (own) return { from: own.from, to: own.to, link: false };
  }
  const module = javaModuleNameAt(view, pos);
  if (module) return { from: module.from, to: module.to, link: false };
  const doc = docOf(view);
  if (doc?.language === "java" && !javaPackageAt(view, pos)) {
    const serviceType = javaServiceTypeAt(view, pos);
    if (serviceType) return { from: serviceType.from, to: serviceType.to, link: false };
  }
  const text =
    (doc && !doc.virtual && workflowUsesAt(view.state.doc, pos, doc.path)) || textReference(view.state.doc, pos);
  if (text) return { from: text.from, to: text.to, link: true };
  const origin = definitionOriginAt(view, pos);
  if (origin) return { from: origin.from, to: origin.to, link: false };
  const word = navigationWord(view, pos);
  return word && word.from < word.to ? { from: word.from, to: word.to, link: false } : null;
}

/**
 * Whether ⌘-click at `offset` would navigate somewhere, with the declaration
 * info to show; null when there is no target (no underline then, as in IDEA).
 */
async function probeNavigation(
  view: EditorView,
  offset: number,
): Promise<{ info: NavInfo | null; plugin?: NavigationMatch } | null> {
  const plugin = await contributedNavigation(view, offset).catch(() => null);
  if (plugin) return { info: null, plugin };
  const doc = docOf(view);
  let navigable = contributedAtAll<ContributedDefinition>(view.state, CONTRIBUTED_DEFINITION, offset).some(
    (definition) => definition.canHandle?.(view.state, offset) ?? true,
  );
  const javaPackage = doc?.language === "java" ? javaPackageAt(view, offset) : null;
  if (!navigable && doc && javaPackage) navigable = !!(await javaPackageDir(view, doc.path, javaPackage));
  const javaModule = doc?.language === "java" ? javaModuleNameAt(view, offset) : null;
  if (!navigable && javaModule) navigable = !!(await javaModuleTargetCached(javaModule.name, doc?.path ?? ""));
  const javaServiceType = doc?.language === "java" ? javaServiceTypeAt(view, offset) : null;
  if (!navigable && doc && javaServiceType) navigable = await javaServiceTypeProbe(view, doc.path, javaServiceType);
  // Warm the index in the background; if it was empty, invalidation retries this probe.
  if (javaModule || javaServiceType) warmJavaModuleNavigation(doc?.path ?? "");
  if (!navigable && doc) {
    const pos = offsetToPos(view.state.doc, offset);
    let fromSyntax = false;
    try {
      navigable = (await requestNavigation(view, offset, "definition")).length > 0;
    } catch (e) {
      if (!isUnavailable(e)) throw e;
      navigable = !javaPackage && !!(await gotoFallback(view, doc, pos))?.length;
      fromSyntax = true;
    }
    if (!navigable && !fromSyntax && CLANGD_LANGUAGES.has(doc.language))
      navigable = !!(await gotoFallback(view, doc, pos, false))?.length;
    if (!navigable && !fromSyntax && doc.language === "groovy")
      navigable = (await withGroovyClass(view, doc, offset, [])).length > 0;
    if (!navigable && WEB_LANGUAGES.has(doc.language) && !doc.virtual)
      navigable = !!(await lspRequest(() => commands.webGoto(doc.doc, pos)).catch(() => null))?.targets.length;
    // The index answers across dependency roots too (unresolved imports), but a module path
    // segment is a file rather than a name. Keep member probing consistent with the click path.
    const clangMember = !fromSyntax && CLANGD_LANGUAGES.has(doc.language) && (await onMemberName(doc, pos));
    if (!navigable && !fromSyntax && !javaPackage && !clangMember) {
      const moduleName = importModuleName(view, doc, offset);
      if (moduleName) navigable = !!(await moduleFile(doc, moduleName).catch(() => null));
      else {
        const word = navigationWord(view, offset);
        const name = word ? view.state.sliceDoc(word.from, word.to) : null;
        const targets = name ? await indexDefinitions(doc.path, name).catch(() => []) : [];
        navigable = targets.length > 0 || (await unqualifiedCallTargets(view, doc, offset)).length > 0;
      }
    }
  }
  if (!navigable && doc && doc.path.startsWith("git-revision:")) {
    // A revision pane's changed line has no faithful mapped answer: mark the
    // word from the syntax tree alone — an affordance to click, whose target
    // the click still asks the servers for. The diff hands over the ranges it
    // changed; a word fully inside one sits on a changed line.
    const word = navigationWord(view, offset);
    const changed = view.state.facet(findChangedRanges)?.(view.state) ?? [];
    if (word && changed.some((range) => range.from <= word.from && word.to <= range.to)) {
      const start = offsetToPos(view.state.doc, word.from);
      try {
        const at = await structure.nodeAt(doc.doc, { start, end: offsetToPos(view.state.doc, word.to) });
        navigable = identifierText(view.state.doc, at, start) !== null;
      } catch {
        // No grammar for the language: nothing certain to mark.
        navigable = false;
      }
    }
  }
  if (!navigable) return null;
  return { info: null };
}

const linkPlugin = ViewPlugin.fromClass(
  class {
    last: { x: number; y: number } | null = null;
    /** Probe results per word (`from:to`) for the current document. */
    private probed = new Map<
      string,
      { result: { info: NavInfo | null; plugin?: NavigationMatch } | null; at: number }
    >();
    private revision = configurationNavigationRevision();
    private probedDoc: Text | null = null;
    private providerEpoch = -1;
    private probing: string | null = null;
    private off: () => void;
    private offProviders: () => void;
    private disposed = false;
    private hovered: string | null = null;
    private probeVersion = 0;
    private probeTimer: ReturnType<typeof setTimeout> | undefined;
    private middleClickVersion = 0;
    private stopMiddleClick: (() => void) | null = null;
    constructor(readonly view: EditorView) {
      // Window-wide, so ⌘/Ctrl over an unfocused editor underlines too; released anywhere clears it.
      const offModifier = onNavigationModifier((held) => {
        if (held && this.last && !view.dom.contains(pointerTarget())) this.last = null;
        if (!held || this.last) this.show(held);
      });
      // Switching apps can skip mouseleave, even when no modifier was held.
      const onBlur = () => {
        this.last = null;
      };
      window.addEventListener("blur", onBlur);
      this.offProviders = onNavigationProvidersChanged(() => {
        if (this.disposed) return;
        this.probeVersion++;
        clearTimeout(this.probeTimer);
        this.probing = null;
        this.probed.clear();
        this.set(null);
        if (this.last) this.show(navigationModifierHeld());
      });
      // IDEA's macOS "Force touch" shortcut: a force click navigates like ⌘-click
      // (the keyboard dispatcher keeps the system Look Up popover away).
      const onForceDown = (e: Event) => {
        const m = e as MouseEvent;
        if (m.metaKey || m.ctrlKey || m.altKey || m.shiftKey) return;
        if (navigateFromPointer(view, m)) m.preventDefault();
      };
      view.contentDOM.addEventListener("webkitmouseforcedown", onForceDown);
      this.off = () => {
        offModifier();
        window.removeEventListener("blur", onBlur);
        view.contentDOM.removeEventListener("webkitmouseforcedown", onForceDown);
      };
    }
    destroy() {
      this.cancelMiddleClick();
      this.off();
      this.offProviders();
      this.disposed = true;
      this.probeVersion++;
      clearTimeout(this.probeTimer);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.startState.facet(lspDoc) !== update.state.facet(lspDoc)) this.cancelMiddleClick();
    }
    cancelMiddleClick() {
      this.middleClickVersion++;
      this.stopMiddleClick?.();
    }
    startMiddleClick(event: MouseEvent) {
      const view = this.view;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
      if (pos == null) return;
      const source = view.state.doc;
      const context = docOf(view);
      const selection = view.state.selection;
      const version = this.middleClickVersion;
      const doc = view.contentDOM.ownerDocument;
      const win = doc.defaultView!;
      let dragged = false;
      // Tolerate click jitter, but a real selection must never turn into navigation.
      const moved = (e: MouseEvent) =>
        Math.max(Math.abs(e.clientX - event.clientX), Math.abs(e.clientY - event.clientY)) >= 4 ||
        (view.state.selection !== selection &&
          (view.state.selection.ranges.length > 1 || !view.state.selection.main.empty));
      const cancel = () => this.cancelMiddleClick();
      const stop = () => {
        doc.removeEventListener("mousemove", move);
        doc.removeEventListener("mouseup", up);
        doc.removeEventListener("keydown", cancel, true);
        win.removeEventListener("mousedown", cancel, true);
        win.removeEventListener("blur", cancel);
        if (this.stopMiddleClick === stop) this.stopMiddleClick = null;
      };
      const move = (e: MouseEvent) => {
        if (!(e.buttons & 4)) return cancel();
        dragged ||= moved(e);
      };
      const up = (e: MouseEvent) => {
        if (e.button !== 1) return;
        dragged ||= moved(e);
        doc.removeEventListener("mousemove", move);
        doc.removeEventListener("mouseup", up);
        if (
          dragged ||
          e.altKey !== event.altKey ||
          e.ctrlKey !== event.ctrlKey ||
          e.metaKey !== event.metaKey ||
          e.shiftKey !== event.shiftKey ||
          !view.contentDOM.contains(e.target as Node)
        ) {
          stop();
          return;
        }
        // CodeMirror's document mouseup handler must finish before we replace its selection.
        queueMicrotask(() => {
          stop();
          if (
            version !== this.middleClickVersion ||
            this.disposed ||
            view.state.doc !== source ||
            docOf(view) !== context
          )
            return;
          view.dispatch({ selection: EditorSelection.cursor(pos), effects: setLink.of(null) });
          view.focus();
          void gotoTargets(view, "definition", pos);
        });
      };
      this.stopMiddleClick = stop;
      doc.addEventListener("mousemove", move);
      doc.addEventListener("mouseup", up);
      doc.addEventListener("keydown", cancel, true);
      win.addEventListener("mousedown", cancel, true);
      win.addEventListener("blur", cancel);
    }
    private set(value: LinkState | null) {
      const current = this.view.state.field(linkField);
      if (
        current === value ||
        (current && value && current.from === value.from && current.to === value.to && current.info === value.info)
      )
        return;
      if (!current && !value) return;
      this.view.dispatch({ effects: setLink.of(value) });
    }
    show(meta: boolean) {
      const view = this.view;
      const doc = meta ? docOf(view) : null;
      // Underline whole links once the server's links are in.
      if (doc && !doc.virtual && !knownLinks(view))
        void documentLinks(view, doc).then(() => {
          if (!this.disposed && view.state.field(linkField)) this.show(true);
        });
      const target = meta && this.last ? linkAt(view, this.last.x, this.last.y) : null;
      const hovered = target ? `${target.from}:${target.to}` : null;
      if (hovered !== this.hovered) {
        this.hovered = hovered;
        this.probeVersion++;
        clearTimeout(this.probeTimer);
        this.probing = null;
      }
      if (!target) {
        this.probeVersion++;
        clearTimeout(this.probeTimer);
        this.probing = null;
        this.set(null);
        return;
      }
      if (target.link) {
        this.probing = null;
        this.set({ from: target.from, to: target.to, info: null });
        return;
      }
      if (
        this.probedDoc !== view.state.doc ||
        this.providerEpoch !== navigationEpoch() ||
        this.revision !== configurationNavigationRevision()
      ) {
        this.providerEpoch = navigationEpoch();
        this.revision = configurationNavigationRevision();
        this.probeVersion++;
        clearTimeout(this.probeTimer);
        this.probing = null;
        this.probed.clear();
        this.probedDoc = view.state.doc;
      }
      const key = `${target.from}:${target.to}`;
      const hit = this.probed.get(key);
      // Configuration targets appear as the Java import progresses: they expire, and a
      // remembered target must still be in the shared results. Other results last until an edit.
      const config = isConfigurationDocument(view);
      if (
        hit &&
        (!config || Date.now() - hit.at < (hit.result ? CONFIGURATION_NAVIGATION_MAX_AGE : 1000)) &&
        (!hit.result || !config || hasConfigurationNavigation(view, target.from))
      ) {
        const found = hit.result;
        const origin = definitionOriginAt(view, target.from);
        this.set(
          found
            ? {
                from: origin?.from ?? found.plugin?.from ?? target.from,
                to: origin?.to ?? found.plugin?.to ?? target.to,
                info: found.info,
              }
            : null,
        );
        return;
      }
      const current = view.state.field(linkField);
      if (current && (current.from !== target.from || current.to !== target.to)) this.set(null);
      if (this.probing === key) return;
      this.probing = key;
      const version = ++this.probeVersion;
      clearTimeout(this.probeTimer);
      // A timed-out probe must be retryable, rather than cached as "no target".
      // A revision pane's first answer derives and type-checks HEAD in the
      // server: give it the time to arrive instead of discarding the link.
      const probeTimeout = doc?.path.startsWith("git-revision:") ? 10000 : 3000;
      this.probeTimer = setTimeout(() => {
        if (this.probeVersion === version) {
          this.probeVersion++;
          this.probing = null;
        }
      }, probeTimeout);
      const docAt = view.state.doc;
      const epochAt = navigationEpoch();
      const revision = this.revision;
      void probeNavigation(view, target.from)
        .then((result) => {
          if (
            this.disposed ||
            view.state.doc !== docAt ||
            this.probeVersion !== version ||
            epochAt !== navigationEpoch() ||
            revision !== configurationNavigationRevision()
          )
            return;
          clearTimeout(this.probeTimer);
          if (this.probed.size >= 128) this.probed.delete(this.probed.keys().next().value!);
          this.probed.set(key, { result, at: Date.now() });
          const origin = definitionOriginAt(view, target.from);
          if (origin) this.probed.set(`${origin.from}:${origin.to}`, { result, at: Date.now() });
          if (this.probing !== key) return;
          this.probing = null;
          if (!result) this.set(null);
          if (result) {
            const from = origin?.from ?? result.plugin?.from ?? target.from;
            const to = origin?.to ?? result.plugin?.to ?? target.to;
            if (origin) this.hovered = `${from}:${to}`;
            this.set({ from, to, info: null });
            // Configuration navigation is a link gesture. Plain hover still
            // shows schema/type documentation; do not cover the key with it here.
            if (result.plugin || isConfigurationDocument(view)) return;
            // Documentation must never delay the link cursor or underline.
            const stale = () => this.disposed || view.state.doc !== docAt || this.probeVersion !== version;
            void loadHover()
              .then(({ requestHover }) => (stale() ? null : requestHover(view, target.from)))
              .then((hover) => {
                if (stale() || !hover) return;
                const info = declarationSummary(hover.contents);
                this.probed.set(key, { result: { info }, at: Date.now() });
                const origin = definitionOriginAt(view, target.from);
                this.set({
                  from: origin?.from ?? target.from,
                  to: origin?.to ?? target.to,
                  info,
                });
              })
              .catch(() => {});
          }
        })
        .catch(() => {
          if (this.disposed || this.probeVersion !== version) return;
          clearTimeout(this.probeTimer);
          this.probing = null;
          // Cancellation and server errors are transient, not negative results.
        });
    }
  },
  {
    eventHandlers: {
      mousemove(e) {
        // Not through a popup or an inlay hint (which navigates on its own ⌘-click) to the text under it.
        const over = e.target instanceof Element ? e.target : null;
        this.last = over?.closest(".cm-tooltip, .cm-lsp-inlay") ? null : { x: e.clientX, y: e.clientY };
        this.show(isNavigationHoverGesture(e));
      },
      mouseleave() {
        this.last = null;
        this.show(false);
      },
      mousedown(e, view) {
        this.cancelMiddleClick();
        if (e.button !== 0 && e.button !== 1) return false;
        if (isAddCaretGesture(e)) return false;
        const rectangle = isRectangularSelectionGesture(e);
        let middleDeclaration = false;
        // The action is enabled only once this pane has focus, so the click focuses it first.
        if (e.button === 0 && !rectangle && !view.hasFocus && isNavigationHoverGesture(e)) placeCaretAndFocus(view, e);
        if (
          dispatchMouseShortcut(e, (id) => {
            if (e.button === 1 && id === "navigate.declaration") {
              middleDeclaration = true;
              return false;
            }
            return placeCaretAndFocus(view, e) != null;
          })
        ) {
          e.preventDefault();
          return true;
        }
        if (e.button === 1) {
          if (middleDeclaration || (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey)) this.startMiddleClick(e);
          // A rectangle press goes on to CodeMirror, which cancels it once the selection starts. Any other
          // press is cancelled here: otherwise WebView2 on Windows starts middle-click autoscroll (IDEA has none).
          return !rectangle && usePlatform.getState().os === "windows";
        }
        if (rectangle || !isNavigationGesture(e)) return false;
        if (!navigateFromPointer(view, e)) return false;
        e.preventDefault();
        return true;
      },
    },
  },
);

/** Puts the caret under the pointer and goes to the declaration there, like a ⌘/Ctrl-click. */
function navigateFromPointer(view: EditorView, e: MouseEvent): boolean {
  const pos = placeCaretAndFocus(view, e);
  if (pos == null) return false;
  void gotoTargets(view, "definition", pos);
  return true;
}

/** Caret first, then focus (WebKit may scroll to the old selection on focus). */
function placeCaretAndFocus(view: EditorView, e: MouseEvent): number | null {
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
  if (pos == null) return null;
  view.dispatch({ selection: EditorSelection.cursor(pos), effects: setLink.of(null) });
  view.focus();
  return pos;
}

// ---------------------------------------------------------------------------
// Document highlights

type HighlightSource = "highlights" | "usagesInFile";

interface HighlightState {
  deco: DecorationSet;
  /** The highlighted usages (the decorations also hold whole-line backgrounds). */
  ranges: readonly { from: number; to: number; kind: Highlight["kind"] }[];
  sticky: boolean;
  /** `usagesInFile` is Find Usages in File's own highlighting, cycled by Find Next / Previous Occurrence. */
  source: HighlightSource;
}

type HighlightItem = { from: number; to: number; kind: Highlight["kind"] };

const setHighlights = StateEffect.define<{
  items: HighlightItem[];
  sticky: boolean;
  source?: HighlightSource;
}>();

const NO_HIGHLIGHTS: HighlightState = { deco: Decoration.none, ranges: [], sticky: false, source: "highlights" };

const OCCURRENCE = "cm-lsp-occurrence";
const KIND_CLASS = {
  text: OCCURRENCE,
  read: `${OCCURRENCE} ${OCCURRENCE}-read`,
  write: `${OCCURRENCE} ${OCCURRENCE}-write`,
};
const marks = {
  text: Decoration.mark({ class: KIND_CLASS.text }),
  read: Decoration.mark({ class: KIND_CLASS.read }),
  write: Decoration.mark({ class: KIND_CLASS.write }),
};
/** The text a multi-line highlight paints with line backgrounds: a line class would also colour its indent. */
const lineText = {
  text: Decoration.mark({ class: "cm-lsp-occurrence-text" }),
  read: Decoration.mark({ class: "cm-lsp-occurrence-text" }),
  write: Decoration.mark({ class: "cm-lsp-occurrence-text cm-lsp-occurrence-text-write" }),
};
const fullLines = {
  text: Decoration.line({ class: KIND_CLASS.text }),
  read: Decoration.line({ class: KIND_CLASS.read }),
  write: Decoration.line({ class: KIND_CLASS.write }),
};

/**
 * Highlights as IDEA paints a text range: one on a single line marks its text; one over
 * several lines (a `return` statement's exit point) is a block, from its start to the right
 * edge, whole lines between, and its last line up to its end.
 */
function highlightDeco(doc: Text, tabSize: number, items: readonly HighlightItem[]): DecorationSet {
  const out = [];
  for (const i of items) {
    if (i.from >= i.to) continue;
    const first = doc.lineAt(i.from);
    const last = doc.lineAt(i.to);
    if (first.number === last.number) {
      out.push(marks[i.kind].range(i.from, i.to));
      continue;
    }
    const col = countColumn(first.text.slice(0, i.from - first.from), tabSize);
    const tail = Decoration.line({
      class: i.kind === "write" ? "cm-lsp-occurrence-tail cm-lsp-occurrence-tail-write" : "cm-lsp-occurrence-tail",
      attributes: { style: `--lsp-occurrence-from: calc(${LINE_INSET}px + ${columnWidth(col)})` },
    });
    out.push(tail.range(first.from), lineText[i.kind].range(i.from, last.from));
    for (let n = first.number + 1; n < last.number; n++) out.push(fullLines[i.kind].range(doc.line(n).from));
    if (i.to > last.from) out.push(marks[i.kind].range(last.from, i.to));
  }
  return Decoration.set(out, true);
}

const highlightField = StateField.define<HighlightState>({
  create: () => NO_HIGHLIGHTS,
  update(value, tr) {
    for (const e of tr.effects)
      if (e.is(setHighlights)) {
        const items = e.value.items.filter((i) => i.from < i.to);
        return {
          deco: highlightDeco(tr.state.doc, tr.state.tabSize, items),
          ranges: items.map(({ from, to, kind }) => ({ from, to, kind })),
          sticky: e.value.sticky,
          source: e.value.source ?? "highlights",
        };
      }
    if (value.source === "usagesInFile") {
      if (tr.docChanged)
        return {
          deco: value.deco.map(tr.changes),
          ranges: value.ranges.map((r) => ({
            from: tr.changes.mapPos(r.from, 1),
            to: tr.changes.mapPos(r.to, -1),
            kind: r.kind,
          })),
          sticky: value.sticky,
          source: value.source,
        };
      // Find Usages in File ends when another search starts or the selection leaves its occurrences.
      if (tr.effects.some((e) => e.is(setSearchQuery) || (e.is(setFindOpen) && e.value))) return NO_HIGHLIGHTS;
      if (tr.selection) {
        const { from, to } = tr.state.selection.main;
        if (!value.ranges.some((r) => r.from === from && r.to === to)) return NO_HIGHLIGHTS;
      }
      return value;
    }
    // Kept (mapped) until recomputed; ⌘⇧F7 highlights survive edits until Escape.
    if (tr.docChanged)
      return {
        deco: value.deco.map(tr.changes),
        ranges: value.ranges.map((r) => ({
          from: tr.changes.mapPos(r.from, 1),
          to: tr.changes.mapPos(r.to, -1),
          kind: r.kind,
        })),
        sticky: value.sticky,
        source: value.source,
      };
    return value;
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.deco),
    // IDEA's error stripe marks every usage of the element at the caret, writes in their own colour.
    scrollbarMarks.compute([f], (s): readonly ScrollbarMark[] =>
      s.field(f).ranges.map((r) => ({
        from: r.from,
        to: r.to,
        color:
          r.kind === "write" ? "var(--identifier-under-caret-write-stripe)" : "var(--identifier-under-caret-stripe)",
      })),
    ),
  ],
});

/**
 * A folded region holding a highlighted usage colours its placeholder (`…`), the write colour
 * when a write is inside, as IDEA does. The placeholders are fold widgets, which marks don't
 * wrap, so their DOM gets the class after each update that can change it.
 */
const foldOccurrencePlugin = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      this.schedule(view);
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.viewportChanged ||
        u.state.field(highlightField) !== u.startState.field(highlightField) ||
        u.state.field(foldState, false) !== u.startState.field(foldState, false)
      )
        this.schedule(u.view);
    }
    schedule(view: EditorView) {
      view.requestMeasure({ key: this, read: () => null, write: () => paintFoldOccurrences(view) });
    }
  },
);

function paintFoldOccurrences(view: EditorView) {
  const { ranges } = view.state.field(highlightField);
  const folded = foldedRanges(view.state);
  for (const el of view.contentDOM.querySelectorAll<HTMLElement>(".cm-foldPlaceholder")) {
    let kind: "read" | "write" | null = null;
    if (ranges.length) {
      const at = view.posAtDOM(el);
      folded.between(at, at, (from, to) => {
        const inside = ranges.filter((r) => r.from >= from && r.to <= to);
        if (inside.length) kind = inside.some((r) => r.kind === "write") ? "write" : "read";
      });
    }
    el.classList.toggle("cm-lsp-fold-occurrence", kind !== null);
    el.classList.toggle("cm-lsp-fold-occurrence-write", kind === "write");
  }
}

/**
 * The latest usages found per editor, for its current document: a caret landing in one shows
 * them at once while the server is asked again, as IDEA's highlighting follows the caret.
 */
const recentHighlights = new WeakMap<EditorView, { doc: Text; sets: HighlightItem[][] }>();
const RECENT_SETS = 8;

function rememberHighlights(view: EditorView, doc: Text, items: HighlightItem[]) {
  if (!items.length) return;
  let recent = recentHighlights.get(view);
  if (recent?.doc !== doc) recentHighlights.set(view, (recent = { doc, sets: [] }));
  recent.sets = [items, ...recent.sets].slice(0, RECENT_SETS);
}

function recentHighlightsAt(view: EditorView, doc: Text, head: number): HighlightItem[] | null {
  const recent = recentHighlights.get(view);
  if (recent?.doc !== doc) return null;
  return recent.sets.find((set) => set.some((i) => i.from <= head && head <= i.to)) ?? null;
}

/** IDEA's status bar text while ⌘⇧F7 highlights are shown. */
export const useUsagesStatus = create<{ text: string | null; owner: EditorView | null }>(() => ({
  text: null,
  owner: null,
}));

function setUsagesStatus(owner: EditorView | null, text: string | null) {
  useUsagesStatus.setState({ owner, text });
}

export function usagesStatusText(count: number, name: string, toggleKeys: string | null): string {
  const again = toggleKeys ? `press ${toggleKeys} again to remove the highlighting, ` : "";
  return `${count} ${count === 1 ? "usage" : "usages"} of ${name} found (${again}Escape to remove all highlighting)`;
}

/**
 * Whether the caret is still where it was and sits in one of the highlights currently shown: a
 * later empty or failed lookup at the same position must not blink them off (#13466).
 */
function stillOnShownHighlight(view: EditorView, doc: Text, head: number): boolean {
  const st = view.state.field(highlightField, false);
  return (
    view.state.doc === doc &&
    view.state.selection.main.head === head &&
    !!st?.ranges.some(({ from, to }) => from <= head && head <= to)
  );
}

function clearHighlights(view: EditorView) {
  view.dispatch({ effects: setHighlights.of({ items: [], sticky: false }) });
  if (useUsagesStatus.getState().owner === view) setUsagesStatus(null, null);
}
/** IDEA's status bar text while Find Usages in File shows its occurrences. */
export function usagesInFileStatusText(count: number): string {
  return count === 1 ? tx("1 usage in file") : tx`${count} usages in file`;
}

export interface UsageOccurrence {
  from: number;
  to: number;
}

function isUsageWord(term: string): boolean {
  if (!term) return false;
  for (const ch of term) if (!IDENTIFIER_CHAR.test(ch)) return false;
  return true;
}

/** Every occurrence of `term` in `text`: whole words only when `term` is a word, otherwise literal substrings. */
export function findUsageOccurrences(text: string, term: string): UsageOccurrence[] {
  if (!term) return [];
  const whole = isUsageWord(term);
  const out: UsageOccurrence[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf(term, from);
    if (at < 0) break;
    const to = at + term.length;
    if (!whole || (!IDENTIFIER_CHAR.test(charAround(text, at - 1)) && !IDENTIFIER_CHAR.test(charAround(text, to)))) {
      out.push({ from: at, to });
      from = to;
    } else from = at + 1;
  }
  return out;
}

/** Find Usages in File's search term: the primary selection, or the identifier at the caret. */
export function usagesInFileTerm(state: EditorState): string | null {
  const main = state.selection.main;
  if (main.from < main.to) return state.sliceDoc(main.from, main.to);
  const line = state.doc.lineAt(main.head);
  const span = identifierAround(line.text, main.head - line.from);
  return span ? line.text.slice(span.from, span.to) : null;
}

/** Sorts occurrences in file order, dropping empty and duplicate ranges. */
function normalizeUsages(items: readonly HighlightItem[]): HighlightItem[] {
  const seen = new Set<string>();
  const out: HighlightItem[] = [];
  for (const item of items) {
    if (item.from >= item.to) continue;
    const key = `${item.from}:${item.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** Shows semantic Find Usages in File occurrences and selects the first one in file order. */
function applyUsagesInFile(view: EditorView, raw: readonly HighlightItem[], fromSyntax: boolean): boolean {
  const items = normalizeUsages(raw);
  if (!items.length) return false;
  const first = items[0]!;
  view.dispatch({
    selection: EditorSelection.single(first.from, first.to),
    effects: setHighlights.of({ items, sticky: true, source: "usagesInFile" }),
    scrollIntoView: true,
    userEvent: "select.search",
  });
  if (fromSyntax) showHint(view, SYNTAX_NOTE, { timeout: 2500 });
  setUsagesStatus(view, usagesInFileStatusText(items.length));
  return true;
}

/** The literal text search Find Usages in File falls back to when there is no symbol to ask about. */
function searchUsagesInFileText(view: EditorView, term: string): boolean {
  const { state } = view;
  const occurrences = findUsageOccurrences(state.doc.toString(), term);
  if (!occurrences.length) {
    if (state.field(highlightField, false)?.source === "usagesInFile") clearHighlights(view);
    showHint(view, "No usages found in file");
    return false;
  }
  const main = state.selection.main;
  const target =
    occurrences.find((o) => o.from === main.from && o.to === main.to) ??
    occurrences.find((o) => o.from <= main.head && main.head <= o.to) ??
    occurrences.find((o) => o.from >= main.head) ??
    occurrences.find((o) => o.from >= main.from) ??
    occurrences[0]!;
  const items = occurrences.map(({ from, to }): HighlightItem => ({ from, to, kind: "text" }));
  view.dispatch({
    selection: EditorSelection.single(target.from, target.to),
    effects: setHighlights.of({ items, sticky: true, source: "usagesInFile" }),
    scrollIntoView: true,
    userEvent: "select.search",
  });
  setUsagesStatus(view, usagesInFileStatusText(occurrences.length));
  return true;
}

/**
 * ⌘/Ctrl+F7: highlight every usage of the symbol at the caret (or of a selected identifier) in the
 * current file using the same lookups as Highlight Usages in File — the language server first, and
 * a certain local's same-scope occurrences from the syntax tree without one — select the first
 * occurrence, and show the count in the status bar. A non-symbol selection, a position the server
 * finds no symbol at and a file without language support search the text literally instead.
 * Escape or a new selection/search clears it; Find Next / Previous Occurrence cycle its occurrences.
 */
export async function findUsagesInFile(view: EditorView): Promise<boolean> {
  const { state } = view;
  const term = usagesInFileTerm(state);
  if (term === null) {
    if (state.field(highlightField, false)?.source === "usagesInFile") clearHighlights(view);
    showHint(view, "No usages found in file");
    return false;
  }
  const main = state.selection.main;
  // A selection that is not a word/identifier (e.g. `a+b`) is text to find, not a symbol.
  if (main.from < main.to && !isUsageWord(term)) return searchUsagesInFileText(view, term);
  const doc = docOf(view);
  if (doc) {
    await whenSynced(view);
    const synced = view.state;
    const sel = synced.selection.main;
    if (!view.dom.isConnected || synced.doc !== state.doc || sel.from !== main.from || sel.to !== main.to) return false;
    const pos = sel.empty ? sel.head : sel.from;
    const result = await lookupHighlights(view, doc, synced, pos);
    if (result.kind === "stale") return false;
    if (
      !view.dom.isConnected ||
      view.state.doc !== synced.doc ||
      view.state.selection.main.from !== main.from ||
      view.state.selection.main.to !== main.to
    )
      return false;
    if (result.kind === "lsp") {
      if (normalizeUsages(result.items).length) return applyUsagesInFile(view, result.items, false);
      // The server found nothing at this position: it is not a symbol, so search the text.
    } else if (result.kind === "syntax") {
      return applyUsagesInFile(view, result.items, true);
    } else if (result.syntax === "none") {
      // The language supports syntax locals, this is not a certain one, and no server answered:
      // a text search would only match other names, so stop here.
      if (view.state.field(highlightField, false)?.source === "usagesInFile") clearHighlights(view);
      if (result.error) reportLspError(view, result.error, true);
      else showHint(view, NO_SERVER);
      return false;
    }
    // `syntax === "unsupported"`: no language support to ask; search the text.
  }
  return searchUsagesInFileText(view, term);
}

/** Find Next / Previous Occurrence while Find Usages in File is active: step and wrap through its occurrences. */
export function stepUsagesInFile(view: EditorView, dir: 1 | -1): boolean {
  const st = view.state.field(highlightField, false);
  if (st?.source !== "usagesInFile" || !st.ranges.length) return false;
  const ranges = [...st.ranges].sort((a, b) => a.from - b.from);
  const sel = view.state.selection.main;
  const target =
    dir > 0
      ? (ranges.find((r) => r.from >= sel.to) ?? ranges[0]!)
      : ([...ranges].reverse().find((r) => r.to <= sel.from) ?? ranges[ranges.length - 1]!);
  view.dispatch({
    selection: EditorSelection.single(target.from, target.to),
    scrollIntoView: true,
    userEvent: "select.search",
  });
  return true;
}

/** How looking up the occurrences at a position ended. */
type HighlightLookup =
  | { kind: "lsp"; items: HighlightItem[] }
  | { kind: "syntax"; items: HighlightItem[] }
  | { kind: "unresolved"; error: unknown; syntax: "unsupported" | "none" }
  | { kind: "stale" };

type SyntaxHighlightStatus =
  | { status: "ok"; items: LocalHighlight[] }
  | { status: "unsupported" }
  | { status: "none" }
  | { status: "stale" };

/**
 * The semantic occurrences at `pos`: the language server's document highlights, else a certain
 * local's same-scope occurrences from the syntax tree. `state` is the snapshot `pos` refers to;
 * any document or caret change while a request runs ends in `stale`.
 */
async function lookupHighlights(
  view: EditorView,
  doc: EditorDocContext,
  state: EditorState,
  pos: number,
): Promise<HighlightLookup> {
  const stale = () =>
    !view.dom.isConnected ||
    view.state.doc !== state.doc ||
    view.state.selection.main.head !== state.selection.main.head;
  let lspError: unknown = null;
  if (!highlightsBackoff.active(doc.doc)) {
    try {
      const items = await lspRequest(() => commands.lspDocumentHighlights(doc.doc, offsetToPos(state.doc, pos)));
      if (stale()) return { kind: "stale" };
      return {
        kind: "lsp",
        items: items.map((h) => ({ ...rangeToOffsets(state.doc, h.range), kind: h.kind })),
      };
    } catch (e) {
      if (isCancelled(e)) return { kind: "stale" };
      if (isUnavailable(e)) highlightsBackoff.mark(doc.doc);
      lspError = e;
    }
  }
  // No usable server: only a certain local's same-scope occurrences (anything wider is too noisy to guess).
  const local = await syntaxHighlights(view, doc, state, pos);
  if (local.status === "stale") return { kind: "stale" };
  if (stale()) return { kind: "stale" };
  if (local.status === "ok")
    return {
      kind: "syntax",
      items: local.items.map((h) => ({ ...rangeToOffsets(state.doc, h.range), kind: h.kind })),
    };
  return { kind: "unresolved", error: lspError, syntax: local.status };
}

async function syntaxHighlights(
  view: EditorView,
  doc: EditorDocContext,
  state: EditorState,
  pos: number,
): Promise<SyntaxHighlightStatus> {
  const stale = () =>
    !view.dom.isConnected ||
    view.state.doc !== state.doc ||
    view.state.selection.main.head !== state.selection.main.head;
  try {
    const support = await structure.support(doc.language);
    if (stale()) return { status: "stale" };
    if (!support.locals) return { status: "unsupported" };
    await whenSynced(view);
    if (stale()) return { status: "stale" };
    const locals = await structure.locals(doc.doc, offsetToPos(state.doc, pos));
    if (stale()) return { status: "stale" };
    const items = localHighlights(locals);
    return items ? { status: "ok", items } : { status: "none" };
  } catch (e) {
    if (!isCancelled(e)) console.debug("[syntax] highlight fallback", e);
    return { status: "none" };
  }
}

/**
 * A click moves the caret and asks for the usages at once, but painting the marks before the
 * button is released replaces the line DOM under the pressed pointer. The browser may then pair
 * the mousedown and mouseup with different elements (the click vanishes) or write a stale DOM
 * selection back over the clicked caret, and the lookup at the restored caret clears the marks
 * again (#13716). Non-sticky marks are therefore painted once the pointer is released.
 */
class HighlightPainter {
  private pressed = false;
  private pending: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private off: () => void;

  constructor(view: EditorView) {
    const down = (e: PointerEvent) => {
      if (e.button === 0) this.pressed = true;
    };
    const up = () => {
      this.pressed = false;
      this.flush();
    };
    const doc = view.dom.ownerDocument;
    const win = doc.defaultView;
    view.contentDOM.addEventListener("pointerdown", down, true);
    doc.addEventListener("pointerup", up, true);
    doc.addEventListener("pointercancel", up, true);
    win?.addEventListener("blur", up);
    this.off = () => {
      view.contentDOM.removeEventListener("pointerdown", down, true);
      doc.removeEventListener("pointerup", up, true);
      doc.removeEventListener("pointercancel", up, true);
      win?.removeEventListener("blur", up);
    };
  }

  schedule(paint: () => void) {
    if (!this.pressed) return paint();
    this.pending = paint;
    clearTimeout(this.timer);
    // A pointerup can be lost with the DOM under the pointer replaced: still deliver the answer.
    this.timer = setTimeout(() => {
      this.pressed = false;
      this.flush();
    }, 400);
  }

  private flush() {
    const paint = this.pending;
    this.drop();
    paint?.();
  }

  private drop() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = null;
  }

  destroy() {
    this.off();
    // The view is being changed or destroyed: it takes no more transactions.
    this.drop();
  }
}

const highlightPainters = new WeakMap<EditorView, HighlightPainter>();

/** Paints marks for the caret of `state`, unless the text or the caret changed until it may. */
function paintHighlights(view: EditorView, state: EditorState, paint: () => void) {
  const current = () => {
    if (view.state.doc === state.doc && view.state.selection.main.head === state.selection.main.head) paint();
  };
  const painter = highlightPainters.get(view);
  if (painter) painter.schedule(current);
  else current();
}

async function fetchHighlights(view: EditorView, sticky: boolean) {
  const doc = docOf(view);
  if (!doc) return;
  await whenSynced(view);
  const state = view.state;
  const head = state.selection.main.head;
  const apply = (items: HighlightItem[]) => {
    if (!sticky && view.state.field(highlightField, false)?.source === "usagesInFile") return;
    const paint = () => {
      view.dispatch({ effects: setHighlights.of({ items, sticky: sticky && items.length > 0 }) });
      rememberHighlights(view, state.doc, items);
    };
    if (sticky) paint();
    else paintHighlights(view, state, paint);
    if (!sticky) return;
    if (!items.length) {
      if (useUsagesStatus.getState().owner === view) setUsagesStatus(null, null);
      return;
    }
    const at = items.find((i) => i.from <= head && head <= i.to) ?? state.wordAt(head);
    const name = at ? state.sliceDoc(at.from, at.to) : "";
    setUsagesStatus(
      view,
      usagesStatusText(items.length, name ? `'${name}'` : "the element", shortcutLabel("find.highlightUsages") ?? null),
    );
  };
  const result = await lookupHighlights(view, doc, state, head);
  if (result.kind === "stale") return;
  if (result.kind === "lsp") {
    if (sticky && !result.items.length) showHint(view, "No usages found in file");
    // A server that analyses asynchronously can answer empty again right after it found the usages
    // (PHPantom on `use` imports): keep what is shown instead of blinking it off (#13466).
    if (!sticky && !result.items.length && stillOnShownHighlight(view, state.doc, head)) return;
    apply(result.items);
    return;
  }
  if (result.kind === "syntax") {
    if (sticky) showHint(view, SYNTAX_NOTE, { timeout: 2500 });
    apply(result.items);
    return;
  }
  if (result.error) reportLspError(view, result.error, sticky);
  else if (sticky) showHint(view, NO_SERVER);
  // Drop stale marks from an earlier caret position, unless they still cover the caret and the
  // answer just failed or came back empty at the same spot (#13466).
  if (view.state.field(highlightField).ranges.length && !stillOnShownHighlight(view, state.doc, head)) apply([]);
}

/** ⌘⇧F7: highlight usages of the symbol at the caret until Escape; again on a highlighted usage removes them. */
export function highlightUsages(view: EditorView) {
  const st = view.state.field(highlightField, false);
  const head = view.state.selection.main.head;
  const onUsage = !!st?.ranges.some(({ from, to }) => from <= head && head <= to);
  if (st?.source === "highlights" && st.sticky && onUsage) {
    clearHighlights(view);
    return;
  }
  void fetchHighlights(view, true);
}

/**
 * ⌃⌥↓ / ⌃⌥↑: the next (previous) highlighted usage of the element at the caret,
 * wrapping, with the caret at the same offset inside it.
 */
export function gotoHighlightedUsage(view: EditorView, dir: 1 | -1): boolean {
  const st = view.state.field(highlightField, false);
  if (st?.source !== "highlights") return false;
  const ranges = [...(st?.ranges ?? [])].sort((a, b) => a.from - b.from);
  const head = view.state.selection.main.head;
  const current = ranges.findIndex((r) => r.from <= head && head <= r.to);
  if (ranges.length < 2 || current < 0) return false;
  const target = ranges[(current + dir + ranges.length) % ranges.length]!;
  const pos = Math.min(target.from + (head - ranges[current]!.from), target.to);
  view.dispatch({ selection: EditorSelection.cursor(pos), scrollIntoView: true, userEvent: "select.navigate" });
  return true;
}

/**
 * Whether only whitespace or a line's end touches `pos`: there is no element to ask about.
 * Punctuation may be one: rust-analyzer marks the exits of a function at `?` and `->`.
 */
function blankAt(doc: Text, pos: number): boolean {
  const line = doc.lineAt(pos);
  const at = pos - line.from;
  return !line.text.slice(Math.max(0, at - 1), at + 1).trim();
}

const highlightPlugin = ViewPlugin.fromClass(
  class {
    // Keyboard moves wait a little, so holding an arrow key does not ask for every line.
    private request = debounce(() => void fetchHighlights(this.view, false), 100);
    private painter: HighlightPainter;
    constructor(private view: EditorView) {
      this.painter = new HighlightPainter(view);
      highlightPainters.set(view, this.painter);
    }
    update(u: ViewUpdate) {
      const before = u.startState.field(highlightField);
      const st = u.state.field(highlightField);
      if (before.source === "usagesInFile" && st.source !== "usagesInFile") {
        this.request.cancel();
        if (useUsagesStatus.getState().owner === this.view) setUsagesStatus(null, null);
        return;
      }
      // Recomputed after caret moves and, like IDEA's daemon, after edits.
      if (!u.selectionSet && !u.docChanged) return;
      if (st.sticky) {
        this.request.cancel();
        return;
      }
      const clear = () => {
        this.request.cancel();
        if (st.ranges.length)
          queueMicrotask(() => this.view.dispatch({ effects: setHighlights.of({ items: [], sticky: false }) }));
      };
      // Code Editing › "Usages of element at caret".
      if (!editorPrefs().codeEditing.highlightUsages || !u.state.selection.main.empty) {
        clear();
        return;
      }
      const doc = u.state.doc;
      const head = u.state.selection.main.head;
      const known = u.docChanged ? null : recentHighlightsAt(this.view, doc, head);
      if (known)
        queueMicrotask(() => {
          const now = this.view.state;
          if (now.doc === doc && now.selection.main.head === head)
            paintHighlights(this.view, now, () =>
              this.view.dispatch({ effects: setHighlights.of({ items: known, sticky: false }) }),
            );
        });
      if (!known && blankAt(doc, head)) {
        clear();
        return;
      }
      // A click asks at once (IDEA highlights as the caret lands).
      if (u.transactions.some((tr) => tr.isUserEvent("select.pointer"))) {
        this.request.cancel();
        void fetchHighlights(this.view, false);
      } else this.request();
    }
    destroy() {
      this.request.cancel();
      this.painter.destroy();
      highlightPainters.delete(this.view);
      if (useUsagesStatus.getState().owner === this.view) setUsagesStatus(null, null);
    }
  },
);

/** ⌘/Ctrl-click in a revision pane (no document, so no link plugin): the same gesture as in an editor. */
export function workingCopyNavigation(): Extension {
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      if (e.button !== 0 || isAddCaretGesture(e) || isRectangularSelectionGesture(e) || !isNavigationHoverGesture(e))
        return false;
      // The actions are enabled only once this pane has focus, so the click focuses it first.
      if (!view.hasFocus) placeCaretAndFocus(view, e);
      if (
        dispatchMouseShortcut(e, () => placeCaretAndFocus(view, e) != null) ||
        (isNavigationGesture(e) && navigateFromPointer(view, e))
      ) {
        e.preventDefault();
        return true;
      }
      return false;
    },
  });
}

export function navigationExtension(): Extension {
  return [
    EditorView.updateListener.of((u) => {
      if (u.docChanged) {
        editedAt.set(u.view, performance.now());
        invalidateConfigurationNavigation();
      }
    }),
    linkField,
    linkPlugin,
    highlightField,
    foldOccurrencePlugin,
    highlightPlugin,
    Prec.high(
      keymap.of([
        {
          key: "Escape",
          run: (view) => {
            const st = view.state.field(highlightField, false);
            if (!st?.sticky) return false;
            clearHighlights(view);
            return true;
          },
        },
      ]),
    ),
  ];
}
