/**
 * Spring event gutter icons on Java documents: a `publishEvent` call navigates to the listeners
 * that receive the event, a listener to the places that publish it. One cancellable request per
 * document answers both directions (`lspSpringEventMarkers`); the source is whichever attached
 * server provides them, and none means no icons. A listener whose return value is published in
 * turn has both icons.
 */
import type { Extension } from "@codemirror/state";
import { type EditorView, GutterMarker } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { dedupeLocations } from "@/editor/lsp/navigation";
import { commands, type SpringEventMarker } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { gutterIconMarkup } from "@/ui";
import { openTargets } from "./implementationGutter";
import { lspMarkerGutter, placeByName } from "./lspMarkerGutter";
import styles from "./LineMarkers.module.css";

type EventMarkers = readonly [SpringEventMarker, ...SpringEventMarker[]];

/** Targets the tooltip names; the chooser lists them all. A listener of every event can have hundreds. */
const TOOLTIP_TARGETS = 20;

/** The targets of a line's markers; calls on one line can share a listener. */
const targetsOf = (markers: EventMarkers) =>
  dedupeLocations(markers.flatMap((m) => m.targets.map((t) => ({ ...t.location, name: t.label }))));

/** Tooltip and accessible name: what clicking does, then the targets. */
export function eventTooltip(markers: EventMarkers): string {
  const head =
    markers[0].direction === "toListener" ? tx("Navigate to Event Listeners") : tx("Navigate to Event Publishers");
  const names = targetsOf(markers).map((t) => t.name);
  return [head, ...names.slice(0, TOOLTIP_TARGETS), ...(names.length > TOOLTIP_TARGETS ? ["…"] : [])].join("\n");
}

/** One target navigates; several open the chooser, unless an edit or a closed editor outdated the click. */
async function openEventTargets(markers: EventMarkers, anchor: { x: number; y: number }, isCurrent: () => boolean) {
  const targets = targetsOf(markers);
  const title =
    markers[0].direction === "toListener"
      ? tx`Choose Event Listener (${targets.length} found)`
      : tx`Choose Event Publisher (${targets.length} found)`;
  await openTargets(targets, anchor, title, [...new Set(markers.map((m) => m.name))].join(", "), {
    targetKind: markers[0].direction,
    isCurrent,
  });
}

class EventMarker extends GutterMarker {
  readonly tooltip: string;
  readonly icon: string;

  constructor(
    readonly markers: EventMarkers,
    private readonly view: EditorView,
  ) {
    super();
    this.tooltip = eventTooltip(markers);
    this.icon =
      markers[0].direction === "toListener" ? "gutter-spring-event-publisher" : "gutter-spring-event-listener";
  }

  // The DOM holds the markers it navigates with: other targets need a new button.
  override eq(other: GutterMarker): boolean {
    return (
      other instanceof EventMarker &&
      other.markers.length === this.markers.length &&
      other.markers.every((m, i) => m === this.markers[i])
    );
  }

  override toDOM(): Node {
    const button = document.createElement("button");
    button.type = "button";
    button.className = styles.stubMarker ?? "";
    button.dataset.springEvent = this.markers[0].direction;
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
      const text = this.view.state.doc;
      const isCurrent = () => this.view.state.doc === text && this.view.dom.isConnected;
      void openEventTargets(this.markers, { x: rect.left, y: rect.bottom + 2 }, isCurrent);
    });
    return button;
  }
}

/** Java source documents of the project; library classes and virtual documents have no events to find. */
export function springEventGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "java") return [];
  return lspMarkerGutter(ctx, {
    request: (request, doc) => commands.lspSpringEventMarkers(request, doc),
    refreshKind: "springEventMarkers",
    place: placeByName,
    kind: (marker) => marker.direction,
    marker: ([first, ...rest], view) => new EventMarker([first.marker, ...rest.map((p) => p.marker)], view),
    order: 53,
  });
}
