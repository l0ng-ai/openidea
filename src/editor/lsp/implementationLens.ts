import { MapMode, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { codeLenses, shownAgain, type CodeLens } from "@/editor/api";
import {
  affectsMarkers,
  fillSharedMarkers,
  markerBatches,
  markerDeps,
  markersOf,
  openMarkerTargets,
  outlinedMarkers,
  peekMarkersOf,
  watchChanges,
  viewStale,
  type DocMarkers,
} from "@/editor/navigation/implementationGutter";
import { candidateKey, type MarkerCandidate, type MarkerGroup } from "@/editor/navigation/lineMarkers";
import { featureBackoff, onLspRefresh, onServerSettled } from "./availability";
import { docOf, debounce, isUnavailable, lspDoc } from "./lsp";
import { inForeground, onForeground } from "./foreground";
import { posToOffset } from "./positions";
import { commands, isCancelled, nextRequestId, onIdeEvent, type DocId, type RequestId } from "@/platform/ipc";
import { editorPrefs } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";

const DEBOUNCE_MS = 500;
const INHERITOR_GROUPS: ReadonlySet<MarkerGroup> = new Set<MarkerGroup>(["inheritors"]);
const implementationsBackoff = featureBackoff();

/**
 * The Inheritors hint of a declaration with `n` of them, worded as IntelliJ IDEA's: an interface
 * has implementations and other classes inheritors; an abstract method (or an interface method
 * without a default body) has implementations and other methods overrides.
 */
export function inheritorsLabel(c: MarkerCandidate, n: number): string {
  if (c.method ? c.abstract : c.interface) return n === 1 ? tx("1 implementation") : tx`${n} implementations`;
  if (c.method) return n === 1 ? tx("1 override") : tx`${n} overrides`;
  return n === 1 ? tx("1 inheritor") : tx`${n} inheritors`;
}

const inheritorsEnabled = () => editorPrefs().inlay.codeVision && editorPrefs().inlay.codeVisionInheritors;

/** Declarations that can have inheritors: extensible types and the methods they can override. */
export function inheritorCandidates(candidates: readonly MarkerCandidate[]): MarkerCandidate[] {
  return candidates.filter((c) => c.inheritable && !c.implicit && !c.viewportInheritors);
}

const setLenses = StateEffect.define<CodeLens[]>();

function initialLenses(state: EditorState): CodeLens[] {
  const ctx = state.facet(lspDoc);
  if (!ctx || !inheritorsEnabled() || implementationsBackoff.active(ctx.doc)) return [];
  const entry = peekMarkersOf(ctx.path, state.doc);
  if (!entry?.outline) return [];
  return lensesOf(state.doc, inheritorCandidates(entry.outline.candidates), entry, ctx.doc);
}

const lensField = StateField.define<CodeLens[]>({
  create: initialLenses,
  update(lenses, tr) {
    for (const e of tr.effects) if (e.is(setLenses)) return e.value;
    if (!tr.docChanged || !lenses.length) return lenses;
    const out: CodeLens[] = [];
    for (const l of lenses) {
      const pos = tr.changes.mapPos(l.pos, -1, MapMode.TrackDel);
      if (pos !== null) out.push({ ...l, pos });
    }
    return out;
  },
  provide: (f) => codeLenses.from(f),
});

function sameLenses(a: readonly CodeLens[], b: readonly CodeLens[]) {
  return a.length === b.length && a.every((l, i) => l.pos === b[i]!.pos && l.title === b[i]!.title);
}

function lensesOf(text: Text, types: readonly MarkerCandidate[], entry: DocMarkers, doc: DocId): CodeLens[] {
  const lenses: CodeLens[] = [];
  for (const c of types) {
    const marker = entry.cache.entries.get(candidateKey(c))?.inheritors;
    if (!marker || !marker.targets.length) continue;
    lenses.push({
      pos: posToOffset(text, { line: c.line, col: c.col }),
      title: inheritorsLabel(c, marker.targets.length),
      tooltip: marker.tooltip,
      // After usages (10), before the author (20).
      order: 15,
      kind: "inheritors",
      // The same chooser as the gutter marker's.
      run: (_view, e) => {
        const rect = e.currentTarget instanceof Element ? e.currentTarget.getBoundingClientRect() : null;
        void openMarkerTargets(
          [marker],
          rect ? { x: rect.left, y: rect.bottom + 2 } : { x: e.clientX, y: e.clientY },
          doc,
        );
      },
    });
  }
  return lenses;
}

class ImplementationsLensPlugin {
  private schedule = debounce(() => void this.run(), DEBOUNCE_MS);
  private generation = 0;
  private skipped = false;
  private yielded = false;
  private request: RequestId | null = null;
  /** The pass's type hierarchy requests: the gutter's pass may be waiting for a cancelled one. */
  private hierarchyRequests = new Set<RequestId>();
  private disposers: Array<() => void>;

  constructor(private view: EditorView) {
    watchChanges();
    this.schedule();
    this.disposers = [
      useProject.subscribe((s, prev) => {
        if (s.settings !== prev.settings) this.refresh();
      }),
      onServerSettled(() => this.refresh()),
      onLspRefresh("inheritance", () => this.refresh()),
      onLspRefresh("codeLens", () => this.refresh()),
      onLspRefresh("javaClasspath", () => this.refresh()),
      onIdeEvent("fsChanged", (e) => {
        if (affectsMarkers([...e.created, ...e.modified, ...e.removed]) && viewStale(this.view)) this.refresh();
      }),
      onForeground((foreground) => {
        if (foreground) {
          if (this.request === null) return;
          this.generation++;
          this.cancelRequest();
          this.yielded = true;
        } else if (this.yielded) {
          this.yielded = false;
          this.refresh();
        }
      }),
    ];
  }

  refresh() {
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.docChanged) {
      this.generation++;
      this.cancelRequest();
      this.refresh();
    } else if (u.viewportChanged || (this.skipped && shownAgain(u))) this.refresh();
  }

  private cancelRequest() {
    for (const id of this.hierarchyRequests) void commands.cancelRequest(id).catch(() => {});
    this.hierarchyRequests.clear();
    if (this.request === null) return;
    void commands.cancelRequest(this.request).catch(() => {});
    this.request = null;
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
    if (!inheritorsEnabled() || implementationsBackoff.active(ctx.doc)) {
      if (!inheritorsEnabled() && view.state.field(lensField).length) view.dispatch({ effects: setLenses.of([]) });
      return;
    }
    const text = view.state.doc;
    const stale = () => gen !== this.generation || view.state.doc !== text;
    const entry = markersOf(ctx.path, text);
    try {
      const { candidates, items } = await outlinedMarkers(ctx, text, entry, stale);
      if (stale()) return;
      const types = inheritorCandidates(candidates);
      const { from, to } = view.viewport;
      const [first, last] = [text.lineAt(from).number - 1, text.lineAt(to).number - 1];
      const batches = markerBatches(types, first, last);
      if (!batches.length) this.show(text, types, entry, ctx.doc);
      for (const batch of batches) {
        const request = (this.request = nextRequestId());
        // oxlint-disable-next-line no-await-in-loop -- batches are ordered; cancellation, staleness and UI updates follow each
        await fillSharedMarkers(
          ctx.path,
          batch,
          INHERITOR_GROUPS,
          markerDeps(ctx, items, request, entry.cache, () => !stale(), this.hierarchyRequests),
          entry.cache,
        );
        if (this.request === request) this.request = null;
        if (stale()) return;
        this.show(text, types, entry, ctx.doc);
        if ((this.skipped = !view.dom.isConnected)) return;
      }
    } catch (e) {
      if (!stale()) entry.cache.incomplete = true;
      if (isUnavailable(e)) implementationsBackoff.mark(ctx.doc);
      else if (!isCancelled(e)) console.debug("[implementationLens]", e);
    }
  }

  private show(text: Text, types: readonly MarkerCandidate[], entry: DocMarkers, doc: DocId) {
    const lenses = lensesOf(text, types, entry, doc);
    if (!sameLenses(this.view.state.field(lensField), lenses)) this.view.dispatch({ effects: setLenses.of(lenses) });
  }

  destroy() {
    this.schedule.cancel();
    this.cancelRequest();
    this.generation++;
    this.disposers.forEach((off) => off());
  }
}

export function implementationsLens(): Extension {
  return [lensField, ViewPlugin.fromClass(ImplementationsLensPlugin)];
}
