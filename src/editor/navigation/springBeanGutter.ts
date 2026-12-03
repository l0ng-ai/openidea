/**
 * Spring bean gutter icons on Java documents: an injection point navigates to the beans it
 * receives, a bean declaration to the injection points that receive it. One cancellable request
 * per document answers both directions (`lspSpringBeanMarkers`); the source is whichever attached
 * server provides them, and none means no icons. Asked again after edits, when the server says
 * the bean model changed (other files edited, a re-import) and when a server settles.
 */
import { RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { iconAreaSource, mapLineStart } from "@/editor/core/cm/iconArea";
import { gutterIconsOn, localAppearanceField } from "@/editor/core/cm/localAppearance";
import { isLibrarySource, shownAgain, type EditorDocContext } from "@/editor/api";
import { debounce, lspRequest } from "@/editor/lsp/lsp";
import { onLspRefresh, onServerSettled } from "@/editor/lsp/availability";
import { inForeground, onForeground } from "@/editor/lsp/foreground";
import { locationItems } from "@/editor/lsp/navigation";
import {
  commands,
  isCancelled,
  nextRequestId,
  onIdeEvent,
  type RequestId,
  type SpringBeanMarker,
} from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { editorPrefs } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import { gutterIconMarkup } from "@/ui";
import { openTargets } from "./implementationGutter";
import styles from "./LineMarkers.module.css";

const DEBOUNCE_MS = 500;

interface PlacedBean {
  marker: SpringBeanMarker;
  /** Start of the marker's line in the current state. */
  pos: number;
}

const setBeans = StateEffect.define<PlacedBean[]>();

const beansField = StateField.define<PlacedBean[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setBeans)) return e.value;
    if (!tr.docChanged || !value.length) return value;
    return value.map((b) => ({ ...b, pos: mapLineStart(tr, b.pos) }));
  },
});

/** Markers on lines of `doc`, left to right within a line. */
export function placeBeans(doc: Text, markers: readonly SpringBeanMarker[]): PlacedBean[] {
  return markers
    .filter((m) => m.range.start.line < doc.lines && m.targets.length)
    .sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.col - b.range.start.col)
    .map((marker) => ({ marker, pos: doc.line(marker.range.start.line + 1).from }));
}

/** Tooltip and accessible name: what clicking does, then each target. */
export function beanTooltip(marker: SpringBeanMarker): string {
  const head =
    marker.direction === "toBean"
      ? tx`Navigate to the beans injected into ${marker.name}`
      : tx`Navigate to the injection points of ${marker.name}`;
  const rows = marker.targets.map((t) => (t.resolution === "candidate" ? `${t.label} — ${tx("candidate")}` : t.label));
  return [head, ...rows].join("\n");
}

/** One target navigates; several open the chooser, each row saying whether it is only a candidate. */
export async function openBeanTargets(marker: SpringBeanMarker, anchor: { x: number; y: number }) {
  const targets = marker.targets.map((t) => ({ ...t.location, name: t.label }));
  const n = targets.length;
  const title =
    marker.direction === "toBean"
      ? tx`Choose Bean for ${marker.name} (${n} found)`
      : tx`Choose Injection Point of ${marker.name} (${n} found)`;
  const candidates = marker.targets.filter((t) => t.resolution === "candidate").map((t) => t.label);
  // Pinned to Find, candidates must not read as certain usages.
  const note = candidates.length ? tx`Candidates, not certain: ${candidates.join(", ")}` : undefined;
  await openTargets(
    targets,
    anchor,
    title,
    marker.name,
    async (locs) => {
      const items = await locationItems(locs);
      return items.map((item, i) =>
        marker.targets[i]!.resolution === "candidate" ? { ...item, detail: tx("candidate") } : item,
      );
    },
    note,
  );
}

class BeanMarker extends GutterMarker {
  readonly tooltip: string;
  readonly icon: string;

  constructor(readonly marker: SpringBeanMarker) {
    super();
    this.tooltip = beanTooltip(marker);
    this.icon = marker.direction === "toBean" ? "gutter-spring-to-bean" : "gutter-spring-to-injection-point";
  }

  // The DOM holds the marker it navigates with: other targets need a new button.
  override eq(other: GutterMarker): boolean {
    return other instanceof BeanMarker && other.marker === this.marker;
  }

  override toDOM(): Node {
    const button = document.createElement("button");
    button.type = "button";
    button.className = styles.stubMarker ?? "";
    button.dataset.springBean = this.marker.direction;
    button.title = this.tooltip;
    button.setAttribute("aria-label", this.tooltip);
    button.innerHTML = gutterIconMarkup(this.icon) ?? "";
    // Keep the caret where it was; the click navigates, so the icon also works from the keyboard.
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = button.getBoundingClientRect();
      void openBeanTargets(this.marker, { x: rect.left, y: rect.bottom + 2 });
    });
    return button;
  }
}

/** Marker sets by field value: the icon area asks on every view update (caret moves, scrolling). */
const markerSets = new WeakMap<readonly PlacedBean[], RangeSet<BeanMarker>>();

function beanSet(placed: readonly PlacedBean[]): RangeSet<BeanMarker> {
  let set = markerSets.get(placed);
  if (!set) {
    set = RangeSet.of(
      placed.map(({ marker, pos }) => new BeanMarker(marker).range(pos)),
      true,
    );
    markerSets.set(placed, set);
  }
  return set;
}

const live = new Set<BeansPlugin>();
let watching = false;

function watchChanges() {
  if (watching) return;
  watching = true;
  const refreshAll = () => {
    for (const plugin of live) plugin.refreshSoon();
  };
  // The server's own "markers changed" (another file edited, a re-import), or it (re)started.
  onLspRefresh("springBeanMarkers", refreshAll);
  // Answers given while a server was importing may be incomplete.
  onServerSettled(refreshAll);
  // A stopped or removed source must not leave icons that navigate to old targets.
  onIdeEvent("languageServer", (e) => {
    if (e.status === "stopped" || e.status === "crashed") refreshAll();
  });
  onIdeEvent("languageServerRemoved", refreshAll);
  // Requests the user waits for go first (Go to Declaration, a refactoring), as for the inheritance icons.
  onForeground((foreground) => {
    for (const plugin of live) {
      if (foreground) plugin.yieldToNavigation();
      else plugin.resumeAfterNavigation();
    }
  });
}

class BeansPlugin {
  private refresh = debounce(() => void this.run(), DEBOUNCE_MS);
  private generation = 0;
  private skipped = false;
  private request: RequestId | null = null;
  /** A pass was cancelled or held back by a navigation: run again once it is done. */
  private yielded = false;
  private offSettings: () => void;

  constructor(
    private view: EditorView,
    private ctx: EditorDocContext,
  ) {
    live.add(this);
    watchChanges();
    this.refresh();
    // Turning Gutter Icons back on asks again.
    this.offSettings = useProject.subscribe((s, prev) => {
      if (s.settings !== prev.settings) this.refresh();
    });
  }

  /** The markers on screen may be stale: an answer already on its way is dropped. */
  refreshSoon() {
    this.generation++;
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
      this.cancelRequest();
      this.refresh();
    } else if (this.skipped && shownAgain(u)) this.refresh();
    // A local Gutter Icons override can turn the icons on.
    else if (u.startState.field(localAppearanceField, false) !== u.state.field(localAppearanceField, false))
      this.refresh();
  }

  private cancelRequest() {
    if (this.request === null) return;
    void commands.cancelRequest(this.request).catch(() => {});
    this.request = null;
  }

  private show(placed: PlacedBean[]) {
    const current = this.view.state.field(beansField);
    if (current.length || placed.length) this.view.dispatch({ effects: setBeans.of(placed) });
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
    if (isLibrarySource(this.ctx) || !gutterIconsOn(view.state, undefined, editorPrefs())) {
      this.show([]);
      return;
    }
    const text = view.state.doc;
    const stale = () => gen !== this.generation || view.state.doc !== text;
    const request = (this.request = nextRequestId());
    try {
      const markers = await lspRequest(
        () => commands.lspSpringBeanMarkers(request, this.ctx.doc),
        () => !stale(),
      );
      if (stale()) return;
      this.show(placeBeans(text, markers ?? []));
    } catch (e) {
      if (stale()) return;
      // A failed answer leaves no icon that could navigate to an old target.
      this.show([]);
      if (!isCancelled(e)) console.debug("[springBeans]", e);
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  destroy() {
    this.refresh.cancel();
    this.cancelRequest();
    this.offSettings();
    this.generation++;
    live.delete(this);
  }
}

/** Java source documents of the project; library classes and virtual documents have no beans to find. */
export function springBeanGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "java") return [];
  return [
    beansField,
    ViewPlugin.define((view) => new BeansPlugin(view, ctx)),
    // After the inheritance icons (order 50), in the shared icon area.
    iconAreaSource.of({
      order: 51,
      markers: (view) => (gutterIconsOn(view.state) ? beanSet(view.state.field(beansField)) : RangeSet.empty),
    }),
  ];
}
