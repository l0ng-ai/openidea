/**
 * Per-document gutter markers answered by one language-server request: Spring bean, AOP and
 * event navigation (`lspSpringBeanMarkers`, `lspSpringAopMarkers`, `lspSpringEventMarkers`). One
 * cancellable request per document and 500 ms debounce; late answers are dropped. The markers follow their lines through
 * edits, and are asked again when the server says they changed, when it settles, and when a
 * source server stops or is removed. Library sources and documents without Gutter Icons ask
 * nothing; a navigation the user waits for is served first. Markers of one kind on one line share
 * one icon, as IDEA merges a line's mergeable markers (`MergeableLineMarkerInfo`).
 */
import { RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { iconAreaSource } from "@/editor/core/cm/iconArea";
import { gutterIconsOn, localAppearanceField, type GutterIconGroup } from "@/editor/core/cm/localAppearance";
import { isLibrarySource, shownAgain, type EditorDocContext } from "@/editor/api";
import { debounce, isUnavailable, lspRequest } from "@/editor/lsp/lsp";
import { onLspRefresh, onServerSettled, type FeatureBackoff } from "@/editor/lsp/availability";
import { inForeground, onForeground } from "@/editor/lsp/foreground";
import {
  commands,
  isCancelled,
  nextRequestId,
  onIdeEvent,
  type IdeError,
  type LspRefreshKind,
  type Range,
  type RequestId,
} from "@/platform/ipc";
import { editorPrefs } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";

const DEBOUNCE_MS = 500;

/** A line's markers of one kind, in `placed` order: one icon each group, the groups in order of their first marker. */
function groupByLineAndKind<M>(
  doc: Text,
  placed: readonly PlacedMarker<M>[],
  kind: (value: M) => string,
): { lineStart: number; markers: [PlacedMarker<M>, ...PlacedMarker<M>[]] }[] {
  const groups = new Map<string, { lineStart: number; markers: [PlacedMarker<M>, ...PlacedMarker<M>[]] }>();
  for (const placement of placed) {
    const lineStart = doc.lineAt(placement.pos).from;
    const key = `${lineStart}:${kind(placement.marker)}`;
    const group = groups.get(key);
    if (group) group.markers.push(placement);
    else groups.set(key, { lineStart, markers: [placement] });
  }
  return [...groups.values()];
}

export interface PlacedMarker<M> {
  marker: M;
  /** UTF-16 document offset of the marked name in the current state. */
  pos: number;
}

/** Markers that have targets, at their names in `doc`, left to right within a line. */
export function placeByName<M extends { range: Range; targets: readonly unknown[] }>(
  doc: Text,
  markers: readonly M[],
): PlacedMarker<M>[] {
  return markers
    .filter((m) => m.range.start.line < doc.lines && m.targets.length)
    .sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.col - b.range.start.col)
    .map((marker) => {
      const line = doc.line(marker.range.start.line + 1);
      return { marker, pos: line.from + Math.min(marker.range.start.col, line.length) };
    });
}

/** What one pass may read besides the document id. */
export interface MarkerPass<C> {
  view: EditorView;
  /** Answers kept for this text and server state: a new map after an edit or when the markers may be stale. */
  memo: Map<string, C>;
  /** False once the pass is outdated or cancelled: check it after each await, before keeping an answer. */
  wanted: () => boolean;
}

export interface MarkerGutterOptions<M, C = unknown> {
  /** Ask the server for this document's markers; `null` when no attached server provides them. */
  request: (
    request: RequestId,
    doc: number,
    pass: MarkerPass<C>,
  ) => Promise<{ status: "ok"; data: M[] | null } | { status: "error"; error: IdeError }>;
  /** The refresh kind the server sends when these markers may have changed. */
  refreshKind: LspRefreshKind;
  /** Markers to show, left to right within a line. */
  place: (doc: Text, markers: readonly M[]) => PlacedMarker<M>[];
  /** The kind of icon a marker shows: a line's markers of one kind share one icon. */
  kind: (value: M) => string;
  /**
   * The gutter icon (a button) for a line's markers of one kind, in line order, at the start of
   * the line it is shown on.
   */
  marker: (values: readonly [PlacedMarker<M>, ...PlacedMarker<M>[]], view: EditorView) => GutterMarker;
  /** Position in the shared icon area, after the inheritance icons (50). */
  order: number;
  /** The Settings › Gutter Icons entry that turns these icons off on its own. */
  group?: GutterIconGroup;
  /** Other view updates that ask again (scrolling, for markers asked for the visible lines). */
  refreshOn?: (update: ViewUpdate) => boolean;
  /** Events, beyond the server's, after which the markers may be stale; returns the unsubscribe. */
  watch?: (stale: () => void) => () => void;
  /** Leave the document alone for a while after the server answered `unavailable`. */
  backoff?: FeatureBackoff;
}

interface LivePlugin {
  readonly refreshKind: LspRefreshKind;
  refreshSoon(): void;
  yieldToNavigation(): void;
  resumeAfterNavigation(): void;
}

const live = new Set<LivePlugin>();
const watchedKinds = new Set<LspRefreshKind>();
let watching = false;

function refreshAll(kind?: LspRefreshKind) {
  for (const plugin of live) if (kind === undefined || plugin.refreshKind === kind) plugin.refreshSoon();
}

function watchChanges(kind: LspRefreshKind) {
  if (!watchedKinds.has(kind)) {
    watchedKinds.add(kind);
    // The server's own "markers changed" (another file edited, a re-import).
    onLspRefresh(kind, () => refreshAll(kind));
  }
  if (watching) return;
  watching = true;
  // Answers given while a server was importing may be incomplete.
  onServerSettled(() => refreshAll());
  // A stopped or removed source must not leave icons that navigate to old targets.
  onIdeEvent("languageServer", (e) => {
    if (e.status === "stopped" || e.status === "crashed") refreshAll();
  });
  onIdeEvent("languageServerRemoved", () => refreshAll());
  // Requests the user waits for go first (Go to Declaration, a refactoring), as for the inheritance icons.
  onForeground((foreground) => {
    for (const plugin of live) {
      if (foreground) plugin.yieldToNavigation();
      else plugin.resumeAfterNavigation();
    }
  });
}

/** Gutter markers of `ctx`'s document, placed as `options` says and drawn by its `marker` factory. */
export function lspMarkerGutter<M, C = unknown>(ctx: EditorDocContext, options: MarkerGutterOptions<M, C>): Extension {
  const setPlaced = StateEffect.define<PlacedMarker<M>[]>();

  const field = StateField.define<PlacedMarker<M>[]>({
    create: () => [],
    update(value, tr) {
      for (const e of tr.effects) if (e.is(setPlaced)) return e.value;
      if (!tr.docChanged || !value.length) return value;
      return value.map((p) => ({ ...p, pos: tr.changes.mapPos(p.pos, 1) }));
    },
  });

  /** Marker sets by view and field value: the icon area asks on every view update (caret moves, scrolling). */
  const markerSets = new WeakMap<EditorView, WeakMap<readonly PlacedMarker<M>[], RangeSet<GutterMarker>>>();

  function placedSet(placed: readonly PlacedMarker<M>[], view: EditorView): RangeSet<GutterMarker> {
    let byValue = markerSets.get(view);
    if (!byValue) markerSets.set(view, (byValue = new WeakMap()));
    let set = byValue.get(placed);
    if (!set) {
      set = RangeSet.of(
        groupByLineAndKind(view.state.doc, placed, options.kind).map(({ markers, lineStart }) =>
          options.marker(markers, view).range(lineStart),
        ),
        true,
      );
      byValue.set(placed, set);
    }
    return set;
  }

  class MarkerPlugin implements LivePlugin {
    readonly refreshKind = options.refreshKind;
    private refresh = debounce(() => void this.run(), DEBOUNCE_MS);
    private generation = 0;
    private skipped = false;
    private request: RequestId | null = null;
    /** A pass was cancelled or held back by a navigation: run again once it is done. */
    private yielded = false;
    private memo = new Map<string, C>();
    private offSettings: () => void;
    private offWatch: () => void;

    constructor(private view: EditorView) {
      live.add(this);
      watchChanges(options.refreshKind);
      this.refresh();
      // Turning Gutter Icons back on asks again.
      this.offSettings = useProject.subscribe((s, prev) => {
        if (s.settings !== prev.settings) this.refresh();
      });
      this.offWatch = options.watch?.(() => this.refreshSoon()) ?? (() => {});
    }

    /** The markers on screen may be stale: an answer already on its way is dropped. */
    refreshSoon() {
      this.generation++;
      this.memo = new Map();
      this.cancelRequest();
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

    update(u: ViewUpdate) {
      if (u.docChanged) {
        this.generation++;
        this.memo = new Map();
        this.cancelRequest();
        this.refresh();
      } else if (this.skipped && shownAgain(u)) this.refresh();
      // A local Gutter Icons override can turn the icons on.
      else if (u.startState.field(localAppearanceField, false) !== u.state.field(localAppearanceField, false))
        this.refresh();
      else if (options.refreshOn?.(u)) this.refresh();
    }

    private cancelRequest() {
      if (this.request === null) return;
      void commands.cancelRequest(this.request).catch(() => {});
      this.request = null;
    }

    private show(placed: PlacedMarker<M>[]) {
      const current = this.view.state.field(field);
      if (current.length || placed.length) this.view.dispatch({ effects: setPlaced.of(placed) });
    }

    private async run() {
      const view = this.view;
      this.skipped = !view.dom.isConnected;
      if (this.skipped) return;
      if (inForeground()) {
        this.yielded = true;
        return;
      }
      const gen = ++this.generation;
      this.cancelRequest();
      // Checked on every pass, as Code Vision does: excluding or including a folder changes it.
      if (isLibrarySource(ctx) || !gutterIconsOn(view.state, options.group, editorPrefs())) {
        this.show([]);
        return;
      }
      if (options.backoff?.active(ctx.doc)) {
        // As after the unavailable answer: no icons kept for text the server was not asked about.
        this.show([]);
        return;
      }
      const text = view.state.doc;
      const stale = () => gen !== this.generation || view.state.doc !== text;
      const request = (this.request = nextRequestId());
      // Set once the pass stopped asking in a tab switched away from: its answer is partial.
      let hidden = false;
      try {
        const markers = await lspRequest(
          () =>
            options.request(request, ctx.doc, {
              view,
              memo: this.memo,
              // A tab switched away from stops asking; it resumes once shown again.
              wanted: () => !stale() && !(hidden ||= !view.dom.isConnected),
            }),
          () => !stale(),
        );
        if (stale()) return;
        if (hidden) {
          // Shown again before the pass ended: the view's shownAgain came first, so ask now.
          if (view.dom.isConnected) this.refresh();
          else this.skipped = true;
          return;
        }
        this.show(options.place(text, markers ?? []));
      } catch (e) {
        if (stale()) return;
        // A failed answer leaves no icon that could navigate to an old target.
        this.show([]);
        if (isUnavailable(e)) options.backoff?.mark(ctx.doc);
        if (!isCancelled(e)) console.debug("[lspMarkers]", e);
      } finally {
        if (this.request === request) this.request = null;
      }
    }

    destroy() {
      this.refresh.cancel();
      this.cancelRequest();
      this.offSettings();
      this.offWatch();
      this.generation++;
      live.delete(this);
    }
  }

  return [
    field,
    ViewPlugin.define((view) => new MarkerPlugin(view)),
    // In the shared icon area, beside the inheritance icons and the other language markers.
    iconAreaSource.of({
      order: options.order,
      markers: (view) =>
        gutterIconsOn(view.state, options.group) ? placedSet(view.state.field(field), view) : RangeSet.empty,
    }),
  ];
}
