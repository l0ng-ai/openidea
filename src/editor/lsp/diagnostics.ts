/**
 * Diagnostics in the editor: the backend pushes full per-(file, producer)
 * replacements (`IdeEvent::diagnostics`); each editor shows the union for its
 * path through `@codemirror/lint` (wavy underlines, no gutter, no lint
 * tooltip — `hover.ts` renders diagnostics together with documentation).
 */
import type { EditorState, Text } from "@codemirror/state";
import { ChangeSet, EditorSelection, StateEffect, StateField } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { forEachDiagnostic, linter, setDiagnostics, type Diagnostic as LintDiagnostic } from "@codemirror/lint";
import type { Diagnostic, Severity } from "@/bindings";
import { commands, ideEventsReady, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { onEditorDiagnostics, pythonDiagnostics } from "@/platform/pythonDiagnostics";
import { publishLocalDiagnosticsBatch, type LocalDiagnosticPublication } from "@/platform/localDiagnostics";
import { intentionsChanged, isLibraryPath, scrollbarMarks, shownAgain, type ScrollbarMark } from "@/editor/api";
import { inlineBackground } from "@/editor/core/cm/inlineBg";
import { rangeToOffsets } from "./positions";
import { lspDoc } from "./lsp";
import { javaUnresolvedTypeClass } from "./unresolvedTypes";
import { highlightingLevelOf, setHighlightingLevel } from "@/editor/core/cm/localAppearance";
import { showHint } from "./hint";
import { editorPrefs } from "@/platform/editorSettings";
import {
  applyProfile,
  diagnosticInspection,
  inspectionProfile,
  isTypoStyled,
  noteDiagnosticCodes,
  subscribeInspectionProfile,
  type InspectionRef,
} from "@/platform/inspections";

export interface DiagnosticPublication {
  source: string;
  items: Diagnostic[];
}

type Listener = (publication?: DiagnosticPublication) => void;

const byPath = new Map<string, Map<string, Diagnostic[]>>();
const listeners = new Map<string, Set<Listener>>();
/** Per path and source: a number that changes with each replacement of the source's list. */
const stamps = new Map<string, Map<string, number>>();
let lastStamp = 0;

/** Diagnostics a UI-side inspection computed for `path` (shown in the editor and Problems). */
export function setFileDiagnostics(path: string, source: string, items: Diagnostic[]) {
  setFileDiagnosticsBatch(path, [{ source, items }]);
}

/**
 * Publishes one inspection pass's replacements for `path` at once: views of the file are
 * notified once for the whole pass, and Problems receives one batch instead of one event per
 * producer.
 */
export function setFileDiagnosticsBatch(path: string, publications: readonly DiagnosticPublication[]) {
  if (!publications.length) return;
  let changed = false;
  const local: LocalDiagnosticPublication[] = [];
  for (const { source, items } of publications) {
    const had = byPath.get(path)?.has(source) ?? false;
    if (storeSource(path, source, items, false).changed) changed = true;
    // `server` names the producer for views that see the diagnostic alone (inspection controls).
    if (items.length || had)
      local.push({
        producer: source,
        items: items.map((d) => (d.server ? d : { ...d, server: source })),
      });
  }
  if (changed) listeners.get(path)?.forEach((l) => l(undefined));
  if (local.length) publishLocalDiagnosticsBatch(path, local);
}

/** Editor views showing the diagnostics of `source` for `path`, by both. */
const holders = new Map<string, number>();

/**
 * Registers a view that publishes `source`'s diagnostics for `path`. The list belongs to the
 * file, not to the view: the returned release clears it only with the last view.
 */
export function holdFileDiagnostics(path: string, source: string): () => void {
  const key = `${source}\n${path}`;
  holders.set(key, (holders.get(key) ?? 0) + 1);
  return () => {
    const left = holders.get(key)! - 1;
    if (left) {
      holders.set(key, left);
      return;
    }
    holders.delete(key);
    setFileDiagnostics(path, source, []);
  };
}

/** Stores one source's replacement; `items` is empty for library paths. */
function storeSource(path: string, source: string, items: Diagnostic[], published = false) {
  // A library source opens read-only: errors a server reports in it (an SDK interface it
  // generated, a dependency's code) are not the user's to fix.
  if (isLibraryPath(path)) items = [];
  let sources = byPath.get(path);
  if (!items.length) {
    if (!sources?.delete(source) && !published) return { changed: false, items };
    if (!sources?.size) byPath.delete(path);
    stamps.get(path)?.delete(source);
  } else {
    let pathStamps = stamps.get(path);
    if (!pathStamps) stamps.set(path, (pathStamps = new Map()));
    pathStamps.set(source, ++lastStamp);
    if (!sources) byPath.set(path, (sources = new Map()));
    sources.set(
      source,
      items.map((d) => ({ ...d, source: d.source ?? source })),
    );
    noteDiagnosticCodes(source, items);
  }
  return { changed: true, items };
}

function storeDiagnostics(path: string, source: string, items: Diagnostic[], published = false) {
  const stored = storeSource(path, source, items, published);
  if (!stored.changed) return;
  listeners.get(path)?.forEach((l) => l(published ? { source, items: stored.items } : undefined));
}

function visibleSources(path: string) {
  const profile = inspectionProfile();
  const sources = new Map<string, readonly Diagnostic[]>();
  for (const [producer, items] of byPath.get(path) ?? []) sources.set(producer, applyProfile(profile, producer, items));
  return pythonDiagnostics(path, sources);
}

/** Diagnostics of `path` under the inspection profile in effect. */
export function diagnosticsFor(path: string): Diagnostic[] {
  if (!byPath.has(path)) return [];
  return [...visibleSources(path).values()].flat();
}

/** Diagnostics stored for `path` under `source`, before the profile is applied. */
export function storedDiagnosticsFor(path: string, source: string): readonly Diagnostic[] {
  return byPath.get(path)?.get(source) ?? [];
}

/** Inspections reporting a problem at `pos` of `path` (profile applied), most severe first. */
export function inspectionsAt(path: string, doc: Text, pos: number): InspectionRef[] {
  const found: { ref: InspectionRef; rank: number }[] = [];
  for (const [producer, items] of visibleSources(path)) {
    for (const d of items) {
      const { from, to } = rangeToOffsets(doc, d.range);
      if (pos < from || pos > to) continue;
      const ref = diagnosticInspection(producer, d);
      if (ref && !found.some((f) => f.ref.id === ref.id)) found.push({ ref, rank: SEVERITY_RANK[d.severity] });
    }
  }
  return found.sort((a, b) => a.rank - b.rank).map((f) => f.ref);
}

export function subscribeDiagnostics(path: string, l: Listener): () => void {
  let set = listeners.get(path);
  if (!set) listeners.set(path, (set = new Set()));
  set.add(l);
  return () => {
    set.delete(l);
    if (!set.size) listeners.delete(path);
  };
}

function clearDiagnostics() {
  if (!byPath.size && !stamps.size) return;
  byPath.clear();
  stamps.clear();
  listeners.forEach((set) => set.forEach((l) => l()));
}

export function installDiagnosticsEvents(): () => void {
  const off = onEditorDiagnostics(
    (e) => storeDiagnostics(e.path, e.source, e.items, true),
    (path) => listeners.get(path)?.forEach((l) => l()),
    (path) => byPath.get(path),
  );
  // Diagnostics published before this window (re)loaded were missed: ask for them again.
  const resend = () => {
    if (isTauri())
      void ideEventsReady()
        .then(() => commands.lspResendDiagnostics())
        .catch(() => {});
  };
  if (useProject.getState().project) resend();
  const offProject = useProject.subscribe((s, prev) => {
    if (s.project?.root === prev.project?.root) return;
    clearDiagnostics();
    if (s.project) resend();
  });
  const offRemote = useRemote.subscribe((s, prev) => {
    const changedSession = s.session !== prev.session;
    const lostConnection = s.lost !== null && prev.lost === null;
    if (!prev.session || (!changedSession && !lostConnection)) return;
    clearDiagnostics();
    if (changedSession && s.session && useProject.getState().project) resend();
  });
  // Another inspection profile (or edits to it) re-filters every open file.
  const offProfile = subscribeInspectionProfile(() => listeners.forEach((set) => set.forEach((l) => l())));
  return () => {
    off();
    offProfile();
    offProject();
    offRemote();
  };
}

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2, hint: 3 };

export interface EditorDiagnostic extends LintDiagnostic {
  problem?: Diagnostic;
}

/**
 * Backend diagnostics → lint diagnostics for `doc` (empty ranges widened to one character).
 * `place` gives an item's offsets in `doc` when its range refers to an earlier text.
 * `extraClass` adds a language's own mark class beside the shared ones.
 */
export function toLintDiagnostics(
  doc: Text,
  items: readonly Diagnostic[],
  place: (d: Diagnostic) => { from: number; to: number } = (d) => rangeToOffsets(doc, d.range),
  extraClass?: (d: Diagnostic) => string | null,
): EditorDiagnostic[] {
  const out: EditorDiagnostic[] = items.map((d) => {
    let { from, to } = place(d);
    if (from === to) {
      const line = doc.lineAt(from);
      if (to < line.to) to++;
      else if (from > line.from) from--;
    }
    const classes = [
      d.unnecessary && "cm-lsp-unnecessary",
      d.deprecated && "cm-lsp-deprecated",
      isTypoStyled(d) && "cm-lsp-typo",
      extraClass?.(d),
    ].filter(Boolean);
    return {
      from,
      to,
      problem: d,
      severity: d.severity,
      message: d.message,
      source: [d.source, isInternalCode(d.code) ? null : d.code].filter(Boolean).join(" ") || undefined,
      markClass: classes.length ? classes.join(" ") : undefined,
    };
  });
  return out.sort((a, b) => a.from - b.from || SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}

/** Problem ids that mean nothing to a reader (jdtls: `67109264`); short ones (TS `2322`) stay. */
const isInternalCode = (code: string | null | undefined) => !!code && /^\d{6,}$/.test(code);

const MARK_COLOR: Partial<Record<Severity, string>> = {
  error: "var(--danger)",
  warning: "var(--warning)",
  info: "var(--info)",
};

/** A diagnostic's mark on the overview lane (the marker bar). */
export interface ProblemMark extends ScrollbarMark {
  to: number;
  severity: Severity;
}

/** Unused code reported below a warning: only greyed out, not counted or marked (IDEA's Unused symbol). */
export const isQuietUnused = (d: LintDiagnostic) =>
  (d.severity === "hint" || d.severity === "info") && !!d.markClass?.includes("cm-lsp-unnecessary");

/** Overview-lane (scrollbar) marks for diagnostics, errors on top. */
export function diagnosticMarks(diags: readonly LintDiagnostic[]): ProblemMark[] {
  const out: ProblemMark[] = [];
  for (const d of diags) {
    const color = MARK_COLOR[d.severity];
    if (!color || isQuietUnused(d) || d.markClass?.includes("cm-lsp-typo")) continue;
    out.push({
      from: d.from,
      to: d.to,
      color,
      tooltip: d.message,
      priority: 3 - SEVERITY_RANK[d.severity],
      severity: d.severity,
    });
  }
  return out;
}

const setMarks = StateEffect.define<readonly ProblemMark[]>();

const marksField = StateField.define<readonly ProblemMark[]>({
  create: () => [],
  update(marks, tr) {
    for (const e of tr.effects) if (e.is(setMarks)) return e.value;
    if (!tr.docChanged || !marks.length) return marks;
    return marks.map((m) => {
      const from = tr.changes.mapPos(m.from);
      return { ...m, from, to: Math.max(from, tr.changes.mapPos(m.to)) };
    });
  },
  provide: (f) => scrollbarMarks.from(f),
});

const NO_MARKS: readonly ProblemMark[] = [];

/** The problems the marker bar shows for `state`'s document, in document order; positions follow edits. */
export function markerBarProblems(state: EditorState): readonly ProblemMark[] {
  return state.field(marksField, false) ?? NO_MARKS;
}

const diagnosticsSync = ViewPlugin.fromClass(
  class {
    private unsubscribe: () => void;
    private pending = false;
    private skipped = false;
    /**
     * Per source: the text its list arrived for and the edits made since. A list's ranges
     * refer to the text it was published for (a saved file, for a build or PHPStan), so
     * when another source updates, each list is placed through the edits since its own
     * arrival instead of being read against the current text again.
     */
    private anchors = new Map<string, { stamp: number; doc: Text; changes: ChangeSet }>();
    constructor(private view: EditorView) {
      const path = view.state.facet(lspDoc)?.path;
      this.unsubscribe = path
        ? subscribeDiagnostics(path, () => {
            this.anchor(path);
            this.schedule();
          })
        : () => {};
      if (path && diagnosticsFor(path).length) {
        this.anchor(path);
        this.schedule();
      }
    }
    /** Lists that changed are anchored at the current text. */
    anchor(path: string) {
      const current = stamps.get(path);
      for (const source of this.anchors.keys()) if (!current?.has(source)) this.anchors.delete(source);
      const doc = this.view.state.doc;
      for (const [source, stamp] of current ?? []) {
        if (this.anchors.get(source)?.stamp !== stamp)
          this.anchors.set(source, { stamp, doc, changes: ChangeSet.empty(doc.length) });
      }
    }
    /** Offsets in the current text of `d`, an item of `source`. */
    place(source: string, d: Diagnostic): { from: number; to: number } {
      const anchor = this.anchors.get(source);
      if (!anchor) return rangeToOffsets(this.view.state.doc, d.range);
      const { from, to } = rangeToOffsets(anchor.doc, d.range);
      const start = anchor.changes.mapPos(from, 1);
      return { from: start, to: Math.max(start, anchor.changes.mapPos(to, -1)) };
    }
    schedule() {
      if (this.pending) return;
      this.pending = true;
      queueMicrotask(() => {
        this.pending = false;
        const path = this.view.state.facet(lspDoc)?.path;
        this.skipped = !this.view.dom.isConnected;
        if (!path || this.skipped) return;
        // IDEA's Syntax and None levels show no diagnostics in the editor; Problems keeps counting.
        if (highlightingLevelOf(this.view.state) !== "inspections") {
          const tr = setDiagnostics(this.view.state, []);
          this.view.dispatch({
            ...tr,
            effects: [...[tr.effects ?? []].flat(), setMarks.of(NO_MARKS)],
          });
          return;
        }
        const items = [...visibleSources(path)].flatMap(([source, list]) => list.map((d) => ({ source, d })));
        const sourceOf = new Map(items.map(({ source, d }) => [d, source]));
        const lint = toLintDiagnostics(
          this.view.state.doc,
          items.map(({ d }) => d),
          (d) => this.place(sourceOf.get(d)!, d),
          // Java greys type references its server reports as unresolved.
          this.view.state.facet(lspDoc)?.language === "java" ? javaUnresolvedTypeClass : undefined,
        );
        const tr = setDiagnostics(this.view.state, lint);
        this.view.dispatch({
          ...tr,
          effects: [...[tr.effects ?? []].flat(), setMarks.of(diagnosticMarks(lint)), intentionsChanged.of(null)],
        });
      });
    }
    update(u: ViewUpdate) {
      if (u.docChanged) for (const anchor of this.anchors.values()) anchor.changes = anchor.changes.compose(u.changes);
      if (u.transactions.some((tr) => tr.effects.some((e) => e.is(setHighlightingLevel)))) this.schedule();
      if (this.skipped && shownAgain(u)) this.schedule();
    }
    destroy() {
      this.unsubscribe();
    }
  },
);

// Effects follow the IDEA schemes: errors wavy red; warnings wavy yellow (dark) or
// a yellow background (light, via --editor-warning-*); weak warnings dotted; typos wavy green.
// WebKit drops a `text-decoration` with a style or colour; `-webkit-text-decoration`, set after
// it, takes the whole value there.
const errorEffect = {
  textDecoration: "var(--editor-error-decoration, underline wavy var(--danger))",
  WebkitTextDecoration: "var(--editor-error-decoration, underline wavy var(--danger))",
  textDecorationThickness: "var(--editor-error-decoration-thickness, auto)",
  fontWeight: "var(--wave-error-bold, inherit)",
  fontStyle: "var(--wave-error-italic, inherit)",
  textDecorationSkipInk: "none",
  textUnderlineOffset: "3px",
};

const warningEffect = {
  textDecoration: "var(--editor-warning-decoration, underline wavy var(--warning))",
  WebkitTextDecoration: "var(--editor-warning-decoration, underline wavy var(--warning))",
  textDecorationThickness: "var(--editor-warning-decoration-thickness, auto)",
  fontWeight: "var(--wave-warning-bold, inherit)",
  fontStyle: "var(--wave-warning-italic, inherit)",
  // Light schemes paint the warning as a background: fill the whole row like the selection
  // (inlineBg grows the mark's box to the row and centres a 1lh-capped fill in it).
  ...inlineBackground("var(--editor-warning-background, transparent)"),
  textDecorationSkipInk: "none",
  textUnderlineOffset: "3px",
};

const infoEffect = {
  textDecoration: "underline dotted color-mix(in srgb, var(--fg-muted) 80%, transparent)",
  WebkitTextDecoration: "underline dotted color-mix(in srgb, var(--fg-muted) 80%, transparent)",
  textDecorationSkipInk: "none",
  textUnderlineOffset: "3px",
};

const lintTheme = EditorView.theme({
  ".cm-lintRange": { backgroundImage: "none", paddingBlock: "0" },
  ".cm-lintRange-error": errorEffect,
  ".cm-lintRange-warning": warningEffect,
  ".cm-lintRange-info": infoEffect,
  ".cm-lintRange-hint": { textDecoration: "none" },
  // Typo level: IDEA's green wavy underline.
  ".cm-lintRange.cm-lsp-typo": {
    textDecoration: "var(--wave-typo-effect, underline wavy var(--wave-typo, var(--success)))",
    WebkitTextDecoration: "var(--wave-typo-effect, underline wavy var(--wave-typo, var(--success)))",
    textDecorationThickness: "var(--wave-typo-effect-thickness, auto)",
    fontWeight: "var(--wave-typo-bold, inherit)",
    fontStyle: "var(--wave-typo-italic, inherit)",
    textDecorationSkipInk: "none",
    textUnderlineOffset: "3px",
  },
  ".cm-lintRange.cm-lsp-unnecessary": {
    textDecoration: "none",
    background: "none",
    // Over any syntax or semantic colour, however specific its rule (IDEA's Unused symbol).
    color: "var(--fg-unused, var(--fg-faint)) !important",
    fontWeight: "var(--fg-unused-bold, inherit)",
    fontStyle: "var(--fg-unused-italic, inherit)",
  },
  ".cm-lintRange.cm-lsp-unnecessary *": { color: "var(--fg-unused, var(--fg-faint)) !important" },
  ".cm-lintRange.cm-lsp-deprecated": {
    textDecoration: "var(--fg-deprecated-effect, line-through var(--fg-deprecated, var(--fg-muted)))",
    WebkitTextDecoration: "var(--fg-deprecated-effect, line-through var(--fg-deprecated, var(--fg-muted)))",
    textDecorationThickness: "var(--fg-deprecated-effect-thickness, auto)",
    fontWeight: "var(--fg-deprecated-bold, inherit)",
    fontStyle: "var(--fg-deprecated-italic, inherit)",
  },
  // A type reference a Java server reports as unresolved (a missing import) is muted grey over
  // any syntax or semantic colour, like IDEA de-emphasises it; its error underline stays.
  ".cm-lintRange.cm-lsp-unresolved-type": {
    color: "var(--fg-unresolved, var(--fg-muted)) !important",
  },
  ".cm-lintRange.cm-lsp-unresolved-type *": {
    color: "var(--fg-unresolved, var(--fg-muted)) !important",
  },
  // An error or warning on the same range (merged into one mark) keeps its underline.
  ".cm-lintRange-error.cm-lsp-typo, .cm-lintRange-error.cm-lsp-unnecessary": {
    textDecoration: "var(--editor-error-decoration, underline wavy var(--danger))",
    WebkitTextDecoration: "var(--editor-error-decoration, underline wavy var(--danger))",
    textDecorationThickness: "var(--editor-error-decoration-thickness, auto)",
  },
  ".cm-lintRange-warning.cm-lsp-typo, .cm-lintRange-warning.cm-lsp-unnecessary": {
    textDecoration: "var(--editor-warning-decoration, underline wavy var(--warning))",
    WebkitTextDecoration: "var(--editor-warning-decoration, underline wavy var(--warning))",
    textDecorationThickness: "var(--editor-warning-decoration-thickness, auto)",
  },
  // The active warning keeps its fill: it is an image now, which the transparent colour below
  // does not touch.
  ".cm-lintRange-active": { backgroundColor: "transparent" },
  // A problem with no text of its own (on an empty line, on a line break) gets a mark one
  // column wide that takes no room in the line. An inline block, because WebKit does not
  // paint an inline box on a line that is 0 wide.
  ".cm-lintPoint": { position: "static" },
  ".cm-lintPoint-error:after": errorEffect,
  ".cm-lintPoint-warning:after": warningEffect,
  ".cm-lintPoint-info:after": infoEffect,
  ".cm-lintPoint:after": {
    content: '"\\00a0"',
    position: "static",
    display: "inline-block",
    border: "none",
    paddingBlock: "0",
    marginRight: "-1ch",
  },
  ".cm-lintPoint-hint:after": { display: "none" },
});

export function diagnosticsExtension() {
  // The filter must return null: an empty list is truthy, so lint would still mount a
  // zero-height tooltip section, whose neighbour then gets CodeMirror's light-theme
  // `#bbb` separator (the stray light line at the top of hover popups).
  return [
    linter(null, {
      tooltipFilter: (() => null) as unknown as (diagnostics: readonly LintDiagnostic[]) => LintDiagnostic[],
      autoPanel: false,
    }),
    marksField,
    diagnosticsSync,
    lintTheme,
  ];
}

export interface PlacedDiagnostic {
  from: number;
  to: number;
  diagnostic: EditorDiagnostic;
}

export function diagnosticsAt(view: EditorView, pos: number): PlacedDiagnostic[] {
  const out: PlacedDiagnostic[] = [];
  forEachDiagnostic(view.state, (d, from, to) => {
    if (from <= pos && pos <= to) out.push({ from, to, diagnostic: d });
  });
  return out.sort((a, b) => SEVERITY_RANK[a.diagnostic.severity] - SEVERITY_RANK[b.diagnostic.severity]);
}

/**
 * F2 / ⇧F2: the next highlighted problem after (before) the caret, wrapping.
 * Like IDEA, errors take priority: warnings are visited only when the file has
 * no errors. Hints are skipped unless nothing else exists.
 */
export function gotoDiagnostic(view: EditorView, dir: 1 | -1): boolean {
  const all: PlacedDiagnostic[] = [];
  forEachDiagnostic(view.state, (d, from, to) => all.push({ from, to, diagnostic: d }));
  if (!all.length) {
    showHint(view, "No problems in this file");
    return false;
  }
  const best = Math.min(...all.map((p) => Math.min(SEVERITY_RANK[p.diagnostic.severity], 2)));
  // "Next error action goes to high priority problems only" (Code Editing).
  const highOnly = editorPrefs().codeEditing.nextErrorErrorsOnly;
  const list = all
    .filter((p) => (highOnly ? Math.min(SEVERITY_RANK[p.diagnostic.severity], 2) === best : true))
    .sort((a, b) => a.from - b.from);
  const head = view.state.selection.main.head;
  const target =
    dir === 1
      ? (list.find((p) => p.from > head) ?? list[0]!)
      : ([...list].reverse().find((p) => p.from < head && !(p.from <= head && head <= p.to)) ?? list[list.length - 1]!);
  view.dispatch({ selection: EditorSelection.cursor(target.from), scrollIntoView: true, userEvent: "select.navigate" });
  showHint(view, target.diagnostic.message, {
    pos: target.from,
    tone:
      target.diagnostic.severity === "error" ? "error" : target.diagnostic.severity === "warning" ? "warning" : "info",
    timeout: 6000,
  });
  return true;
}

/** ⌘F1 Show Error Description: the problems at the caret, worst first. */
export function showErrorDescription(view: EditorView): boolean {
  const at = diagnosticsAt(view, view.state.selection.main.head);
  if (!at.length) {
    showHint(view, "No problems at the caret");
    return false;
  }
  const worst = at[0]!.diagnostic.severity;
  showHint(view, [...new Set(at.map((p) => p.diagnostic.message))].join("\n"), {
    tone: worst === "error" ? "error" : worst === "warning" ? "warning" : "info",
    timeout: 10000,
  });
  return true;
}
