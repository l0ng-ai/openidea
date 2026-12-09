import { MapMode, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { codeLenses, shownAgain, type CodeLens } from "@/editor/api";
import {
  affectsMarkers,
  fillMarkers,
  markerBatches,
  markerDeps,
  markersOf,
  outlinedMarkers,
  watchChanges,
  type DocMarkers,
} from "@/editor/navigation/implementationGutter";
import { candidateKey, type LineMarker, type MarkerCandidate, type MarkerGroup } from "@/editor/navigation/lineMarkers";
import { featureBackoff, onLspRefresh, onServerSettled } from "./availability";
import { docOf, debounce, isUnavailable } from "./lsp";
import { inForeground, onForeground } from "./foreground";
import { chooserTitle, locationItems, pinToFind } from "./navigation";
import { openPopup } from "./popupStore";
import { posToOffset } from "./positions";
import { commands, isCancelled, nextRequestId, onIdeEvent, type RequestId } from "@/platform/ipc";
import { editorPrefs } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";

const DEBOUNCE_MS = 500;
const INHERITOR_GROUPS: ReadonlySet<MarkerGroup> = new Set<MarkerGroup>(["inheritors"]);
const implementationsBackoff = featureBackoff();

export function implementationsLabel(n: number): string {
  return n === 1 ? tx("1 implementation") : tx`${n} implementations`;
}

async function openImplementations(marker: LineMarker, e: MouseEvent) {
  const el = e.currentTarget instanceof Element ? e.currentTarget : null;
  const rect = el?.getBoundingClientRect();
  const anchor = rect ? { x: rect.left, y: rect.bottom + 2 } : { x: e.clientX, y: e.clientY };
  openPopup({
    kind: "list",
    anchor,
    title: chooserTitle("implementation", marker.name, marker.targets.length),
    items: await locationItems(marker.targets, true),
    pin: pinToFind(marker.name, marker.targets),
  });
}

const implementationsEnabled = () => editorPrefs().inlay.codeVision && editorPrefs().inlay.codeVisionImplementations;

export function implementationTypes(candidates: readonly MarkerCandidate[]): MarkerCandidate[] {
  return candidates.filter((c) => !c.method && c.abstract && c.inheritable);
}

const setLenses = StateEffect.define<CodeLens[]>();

const lensField = StateField.define<CodeLens[]>({
  create: () => [],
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

function lensesOf(text: Text, types: readonly MarkerCandidate[], entry: DocMarkers): CodeLens[] {
  const lenses: CodeLens[] = [];
  for (const c of types) {
    const marker = entry.cache.entries.get(candidateKey(c))?.inheritors;
    if (!marker || !marker.targets.length) continue;
    lenses.push({
      pos: posToOffset(text, { line: c.line, col: c.col }),
      title: implementationsLabel(marker.targets.length),
      tooltip: tx`Show implementations of ${marker.name}`,
      order: 10,
      kind: "implementations",
      run: (_view, e) => void openImplementations(marker, e),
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
      onIdeEvent("fsChanged", (e) => {
        if (affectsMarkers([...e.created, ...e.modified, ...e.removed])) this.refresh();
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
    if (!implementationsEnabled() || implementationsBackoff.active(ctx.doc)) {
      if (!implementationsEnabled() && view.state.field(lensField).length) view.dispatch({ effects: setLenses.of([]) });
      return;
    }
    const text = view.state.doc;
    const stale = () => gen !== this.generation || view.state.doc !== text;
    const entry = markersOf(ctx.path, text);
    try {
      const { candidates, items } = await outlinedMarkers(ctx, text, entry, stale);
      if (stale()) return;
      const types = implementationTypes(candidates);
      const { from, to } = view.viewport;
      const [first, last] = [text.lineAt(from).number - 1, text.lineAt(to).number - 1];
      const batches = markerBatches(types, first, last);
      if (!batches.length) this.show(text, types, entry);
      for (const batch of batches) {
        const request = (this.request = nextRequestId());
        // oxlint-disable-next-line no-await-in-loop -- batches are ordered; cancellation, staleness and UI updates follow each
        await fillMarkers(
          ctx.path,
          batch,
          INHERITOR_GROUPS,
          markerDeps(ctx, items, request, entry.cache, () => !stale()),
          entry.cache,
        );
        if (this.request === request) this.request = null;
        if (stale()) return;
        this.show(text, types, entry);
        if ((this.skipped = !view.dom.isConnected)) return;
      }
    } catch (e) {
      if (isUnavailable(e)) implementationsBackoff.mark(ctx.doc);
      else if (!isCancelled(e)) console.debug("[implementationLens]", e);
    }
  }

  private show(text: Text, types: readonly MarkerCandidate[], entry: DocMarkers) {
    const lenses = lensesOf(text, types, entry);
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
