/**
 * Outline of the active editor, loaded on demand (while the Structure tool
 * window or the File Structure popup is mounted). Reloads when the active
 * editor changes and after 500 ms of idle following edits.
 */
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { editorsFor, onEditorEvent, useEditorRegistry } from "@/editor/api";
import { onLspRefresh } from "@/editor/lsp/availability";
import { lspRequest } from "@/editor/lsp/lsp";
import { projectPythonHierarchy, pythonSupertypeItems } from "@/editor/navigation/pythonHierarchy";
import { call, commands, IpcError, nextRequestId, onIdeEvent, type OutlineItem, type Pos } from "@/platform/ipc";
import { isVirtualUri } from "@/platform/virtualDocs";
import type { MenuItem } from "@/ui";
import { useTasks } from "@/workbench/tasks";
import { loadJson, saveJson } from "../common/open";
import { useTracking } from "../common/tracking";
import {
  inheritedMembers,
  javaRecordComponents,
  typeKey,
  typesIn,
  type InheritedDeps,
  type InheritedMember,
} from "./inherited";
import {
  allKeys,
  applyViewFilter,
  groupByDefiningType,
  keyOutline,
  onlyWidgets,
  sortOutline,
  withInherited,
} from "./outline";

interface OutlineState {
  path: string | null;
  doc: number | null;
  language: string | null;
  items: OutlineItem[] | null;
  /** The Dart server's widget tree of a Flutter file; the Structure view prefers it over `items`. */
  flutter: OutlineItem[] | null;
  loading: boolean;
  error: string | null;
  /** Whether the file's language server answers type hierarchy requests (Show Inherited is offered). */
  inheritedSupported: boolean;
  /** Show Inherited: members of each type's supertypes, by `typeKey`. */
  inherited: ReadonlyMap<string, readonly InheritedMember[]> | null;
}

export const useOutline = create<OutlineState>(() => ({
  path: null,
  doc: null,
  language: null,
  items: null,
  flutter: null,
  loading: false,
  error: null,
  inheritedSupported: false,
  inherited: null,
}));

export const isMarkdownOutline = (state: Pick<OutlineState, "language">) =>
  state.language === "markdown" || state.language === "mdx";

const IDLE_MS = 500;
const consumers = { docked: 0, popup: 0 };
let stop: (() => void) | null = null;
let seq = 0;
let flutterSeq = 0;
let reloadOutline: (() => void) | null = null;
let inheritedRequest: { doc: number; path: string } | null = null;

/** A backend document id for `path` while `fn` runs (open editors are reused). */
async function withDoc<T>(path: string, fn: (doc: number) => Promise<T>): Promise<T> {
  const open = editorsFor(path)[0];
  if (open) return fn(open.ctx.doc);
  const info = await call(isVirtualUri(path) ? commands.docOpenVirtual(path) : commands.docOpen(path));
  try {
    return await fn(info.id);
  } finally {
    void commands.docClose(info.id);
  }
}

const supertypesOf = (doc: number, pos: Pos) => call(commands.lspTypeHierarchy(nextRequestId(), doc, pos, "incoming"));

/** Python's supertypes: its servers declare no `typeHierarchyProvider`, the IDE's graph answers instead. */
async function pythonSupertypesOf(path: string, pos: Pos) {
  const hierarchy = await projectPythonHierarchy().catch(() => null);
  return hierarchy ? pythonSupertypeItems(hierarchy, path, pos) : [];
}

export const inheritedDeps = (path: string, doc: number, python = false): InheritedDeps => ({
  supertypes: python
    ? (p, pos) => pythonSupertypesOf(p, pos)
    : (p, pos) => (p === path ? supertypesOf(doc, pos) : withDoc(p, (d) => supertypesOf(d, pos))),
  outline: (p) =>
    p === path
      ? call(commands.docOutline(doc))
      : python && !editorsFor(p).length
        ? lspRequest(() => commands.docPythonOutlineAt(p))
        : withDoc(p, (d) => call(commands.docOutline(d))),
});

/** Whether a type hierarchy request for the first type reaches a server (none supporting it answers `unavailable`). */
async function probeHierarchy(doc: number, types: readonly OutlineItem[]): Promise<boolean> {
  const first = types[0];
  if (!first) return false;
  try {
    await supertypesOf(doc, first.selection_range.start);
    return true;
  } catch (e) {
    return !(e instanceof IpcError && (e.kind === "unavailable" || e.kind === "cancelled"));
  }
}

// Both surfaces share the outline, but only the docked Python view defaults to showing inherited members.
function wantsInherited(language: OutlineState["language"], options = useStructureOptions.getState()) {
  return (consumers.docked > 0 && options[inheritedOption(language)]) || (consumers.popup > 0 && options.showInherited);
}

async function loadInherited(doc: number, path: string, items: readonly OutlineItem[], my: number, language: string) {
  const types = typesIn(items);
  // Probed once per file; a reload after edits keeps the answer. Python needs no probe: the
  // graph answers its supertypes while its servers declare no type hierarchy.
  const known = useOutline.getState();
  const supported =
    language === "python"
      ? types.length > 0
      : known.path === path && known.inheritedSupported
        ? true
        : await probeHierarchy(doc, types);
  if (my !== seq) return;
  const requested = inheritedRequest?.doc === doc && inheritedRequest.path === path;
  if (!supported || !(wantsInherited(language) || requested)) {
    if (requested) inheritedRequest = null;
    useOutline.setState({ inheritedSupported: supported, inherited: null });
    return;
  }
  useOutline.setState({ inheritedSupported: true });
  const base = inheritedDeps(path, doc, language === "python");
  // Types in the same file often share a base: read each ancestor's outline once per pass.
  const outlines = new Map<string, Promise<OutlineItem[]>>();
  const deps: InheritedDeps = {
    ...base,
    outline: (p) => {
      let o = outlines.get(p);
      if (!o) outlines.set(p, (o = base.outline(p).catch(() => [] as OutlineItem[])));
      return o;
    },
  };
  const active = useEditorRegistry.getState().active;
  if (language === "java" && active?.ctx.doc === doc) {
    deps.recordComponents = javaRecordComponents(active.view.state.doc);
  }
  const entries = await Promise.all(
    types.map(
      async (t) => [typeKey(t), await inheritedMembers(path, t, deps, language === "java").catch(() => [])] as const,
    ),
  );
  if (my === seq) useOutline.setState({ inherited: new Map(entries.filter(([, m]) => m.length)) });
}

/** Loads inherited members for a temporary popup filter without changing persisted options. */
export function requestInheritedMembers() {
  const { doc, path, inherited } = useOutline.getState();
  if (doc === null || path === null) return;
  inheritedRequest = { doc, path };
  if (inherited === null) reloadOutline?.();
}

/** Ends a popup's temporary inherited-member request when its filter is restored or it closes. */
export function releaseInheritedMembers() {
  inheritedRequest = null;
}

async function loadFlutter(doc: number, language: string) {
  const my = ++flutterSeq;
  const flutter = language === "dart" ? await call(commands.docFlutterOutline(doc)).catch(() => null) : null;
  if (my === flutterSeq) useOutline.setState({ flutter });
}

async function load(doc: number, path: string, language: string) {
  const my = ++seq;
  useOutline.setState((s) =>
    s.path === path && s.doc === doc && s.language === language
      ? { loading: true }
      : {
          path,
          doc,
          language,
          items: null,
          flutter: null,
          loading: true,
          error: null,
          inheritedSupported: false,
          inherited: null,
        },
  );
  void loadFlutter(doc, language);
  try {
    const items = await call(commands.docOutline(doc));
    if (my !== seq) return;
    useOutline.setState({ path, doc, items, loading: false, error: null });
    void loadInherited(doc, path, items, my, language);
  } catch (e) {
    if (my === seq) useOutline.setState({ path, doc, loading: false, error: String((e as Error)?.message ?? e) });
  }
}

function start(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const current = () => useEditorRegistry.getState().active?.ctx ?? null;
  const reloadNow = () => {
    clearTimeout(timer);
    const ctx = current();
    if (!ctx) {
      seq++;
      flutterSeq++;
      inheritedRequest = null;
      useOutline.setState({
        path: null,
        doc: null,
        language: null,
        items: null,
        flutter: null,
        loading: false,
        error: null,
        inheritedSupported: false,
        inherited: null,
      });
      return;
    }
    void load(ctx.doc, ctx.path, ctx.language);
  };
  reloadOutline = reloadNow;
  reloadNow();
  const unsubActive = useEditorRegistry.subscribe((s, prev) => {
    if (s.active?.ctx.doc !== prev.active?.ctx.doc || s.active?.ctx.path !== prev.active?.ctx.path) reloadNow();
  });
  const unsubLanguage = onIdeEvent("docLanguage", ({ doc, language }) => {
    const ctx = current();
    if (ctx?.doc !== doc) return;
    clearTimeout(timer);
    void load(doc, ctx.path, language);
  });
  const unsubInherited = useStructureOptions.subscribe((s, prev) => {
    const { language } = useOutline.getState();
    if (wantsInherited(language, s) !== wantsInherited(language, prev)) reloadNow();
  });
  const unsubEdits = useTracking.subscribe((s, prev) => {
    const ctx = current();
    if (!ctx || s.editVersions.get(ctx.path) === prev.editVersions.get(ctx.path)) return;
    clearTimeout(timer);
    timer = setTimeout(reloadNow, IDLE_MS);
  });
  // Published after each analysis, independently of the requests above.
  const unsubFlutter = onLspRefresh("flutterOutline", () => {
    const ctx = current();
    if (ctx) void loadFlutter(ctx.doc, ctx.language);
  });
  const unsubIndex = useTasks.subscribe((state, previous) => {
    const ctx = current();
    if (!previous.indexing || state.indexing || ctx?.language !== "python") return;
    if (wantsInherited(ctx.language) || inheritedRequest?.doc === ctx.doc) reloadNow();
  });
  return () => {
    clearTimeout(timer);
    flutterSeq++;
    if (reloadOutline === reloadNow) reloadOutline = null;
    inheritedRequest = null;
    unsubFlutter();
    unsubIndex();
    unsubActive();
    unsubLanguage();
    unsubInherited();
    unsubEdits();
  };
}

/** Keeps the outline live while the calling component is mounted. */
export function useLiveOutline(surface: keyof typeof consumers = "docked") {
  useEffect(() => {
    const { language } = useOutline.getState();
    const wasRequested = wantsInherited(language);
    consumers[surface]++;
    if (!stop) stop = start();
    else if (!wasRequested && wantsInherited(language)) reloadOutline?.();
    return () => {
      consumers[surface]--;
      if (!consumers.docked && !consumers.popup) {
        stop?.();
        stop = null;
      }
    };
  }, [surface]);
}

// ---------------------------------------------------------------------------
// View options (persisted)

const OPTIONS_KEY = "openidea.structure.options.v1";

interface StructureOptions {
  alphabetical: boolean;
  /** Select the symbol at the caret (IDEA: off; replaces the old `autoscroll`, which defaulted on). */
  autoscrollFromSource: boolean;
  /** Selecting a symbol shows it in the editor (IDEA: on). */
  autoscrollToSource: boolean;
  /** File Structure popup: typing hides non-matching symbols (else only highlights them). */
  narrowDown: boolean;
  showFields: boolean;
  showNonPublic: boolean;
  sortByVisibility: boolean;
  showInherited: boolean;
  showPythonInherited: boolean;
  /** Group inherited members under the supertype that declares them. */
  methodsByDefiningType: boolean;
  /** Flutter outline: hide declarations without widgets (Flutter plugin: off). */
  showOnlyWidgets: boolean;
}

const savedOptions = loadJson<Partial<StructureOptions> | null>(OPTIONS_KEY, null) ?? {};

export const useStructureOptions = create<StructureOptions>(() => ({
  alphabetical: false,
  autoscrollFromSource: false,
  autoscrollToSource: true,
  narrowDown: true,
  showFields: true,
  showNonPublic: true,
  sortByVisibility: false,
  showInherited: false,
  showPythonInherited: savedOptions.showInherited ?? true,
  methodsByDefiningType: false,
  showOnlyWidgets: false,
  ...savedOptions,
}));

useStructureOptions.subscribe((s) =>
  saveJson(OPTIONS_KEY, {
    alphabetical: s.alphabetical,
    autoscrollFromSource: s.autoscrollFromSource,
    autoscrollToSource: s.autoscrollToSource,
    narrowDown: s.narrowDown,
    showFields: s.showFields,
    showNonPublic: s.showNonPublic,
    sortByVisibility: s.sortByVisibility,
    showInherited: s.showInherited,
    showPythonInherited: s.showPythonInherited,
    methodsByDefiningType: s.methodsByDefiningType,
    showOnlyWidgets: s.showOnlyWidgets,
  }),
);

// Keep explicit folds with the open document. Symbols added by a later outline use the language default.
export const useStructureExpansion = create<{ byDoc: ReadonlyMap<number, ReadonlyMap<string, boolean>> }>(() => ({
  byDoc: new Map(),
}));

export function setStructureExpansion(
  doc: number | null,
  keys: readonly string[],
  expanded: ReadonlySet<string> | boolean,
) {
  if (doc === null || !keys.length) return;
  const state = new Map(keys.map((key) => [key, typeof expanded === "boolean" ? expanded : expanded.has(key)]));
  useStructureExpansion.setState(({ byDoc }) => ({ byDoc: new Map(byDoc).set(doc, state) }));
}

onEditorEvent((event) => {
  if (event.type !== "docClosed") return;
  const { byDoc } = useStructureExpansion.getState();
  if (!byDoc.has(event.doc)) return;
  const next = new Map(byDoc);
  next.delete(event.doc);
  useStructureExpansion.setState({ byDoc: next });
});

export const inheritedOption = (language: OutlineState["language"]) =>
  language === "python" ? "showPythonInherited" : "showInherited";

const outlinePreferences = (s: StructureOptions, language: OutlineState["language"]) => ({
  alphabetical: s.alphabetical,
  sortByVisibility: s.sortByVisibility,
  showFields: s.showFields,
  showNonPublic: s.showNonPublic,
  showInherited: s[inheritedOption(language)],
  methodsByDefiningType: s.methodsByDefiningType,
  showOnlyWidgets: s.showOnlyWidgets,
});

type OutlinePreferences = ReturnType<typeof outlinePreferences>;

function outlineNodes(
  items: OutlineState["items"],
  flutter: OutlineState["flutter"],
  inherited: OutlineState["inherited"],
  options: ReturnType<typeof outlinePreferences>,
  language: OutlineState["language"],
) {
  const markdown = isMarkdownOutline({ language });
  const python = language === "python";
  const filtered = applyViewFilter(
    withInherited(keyOutline(flutter ?? items ?? []), options.showInherited ? inherited : null),
    {
      fields: options.showFields,
      nonPublic: python || options.showNonPublic,
    },
  );
  const nodes = sortOutline(
    options.methodsByDefiningType ? groupByDefiningType(filtered) : filtered,
    !markdown && options.alphabetical,
    !markdown && !python && options.sortByVisibility,
  );
  return flutter && options.showOnlyWidgets ? onlyWidgets(nodes) : nodes;
}

/** Snapshot builder for query-event transitions, which cannot call hooks. */
export function getOutlineNodes(widgets = false, overrides?: Partial<OutlinePreferences>) {
  const { items, flutter, inheritedSupported, inherited, language } = useOutline.getState();
  const options = { ...outlinePreferences(useStructureOptions.getState(), language), ...overrides };
  return outlineNodes(items, widgets ? flutter : null, inheritedSupported ? inherited : null, options, language);
}

export function useOutlineNodes(widgets = false, overrides?: Partial<OutlinePreferences>) {
  const items = useOutline((s) => s.items);
  const flutter = useOutline((s) => (widgets ? s.flutter : null));
  const inherited = useOutline((s) => (s.inheritedSupported ? s.inherited : null));
  const language = useOutline((s) => s.language);
  const options = useStructureOptions(useShallow((s) => outlinePreferences(s, language)));
  const effective = useMemo(() => (overrides ? { ...options, ...overrides } : options), [options, overrides]);
  return useMemo(
    () => outlineNodes(items, flutter, inherited, effective, language),
    [items, flutter, inherited, effective, language],
  );
}

export function useStructureHeaderMenu(): MenuItem[] {
  const ready = useOutline((s) => !!s.path && s.items !== null);
  const fromSource = useStructureOptions((s) => s.autoscrollFromSource);
  const toSource = useStructureOptions((s) => s.autoscrollToSource);
  if (!ready) return [];
  return [
    {
      label: "Expand All",
      icon: "expand-all",
      run: () => setStructureExpansion(useOutline.getState().doc, allKeys(getOutlineNodes(true)), true),
    },
    {
      label: "Collapse All",
      icon: "collapse-all",
      run: () => setStructureExpansion(useOutline.getState().doc, allKeys(getOutlineNodes(true)), false),
    },
    { kind: "separator" },
    {
      label: "Autoscroll to Source",
      checked: toSource,
      run: () => useStructureOptions.setState({ autoscrollToSource: !toSource }),
    },
    {
      label: "Autoscroll from Source",
      checked: fromSource,
      run: () => useStructureOptions.setState({ autoscrollFromSource: !fromSource }),
    },
  ];
}
