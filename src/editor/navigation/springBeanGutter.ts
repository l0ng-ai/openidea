/**
 * Spring bean gutter icons on Java documents: an injection point navigates to the beans it
 * receives, a bean declaration to the injection points that receive it. One cancellable request
 * per document answers both directions (`lspSpringBeanMarkers`); the source is whichever attached
 * server provides them, and none means no icons. Asked again after edits, when the server says
 * the bean model changed (other files edited, a re-import) and when a server settles.
 */
import type { Extension, Text } from "@codemirror/state";
import { GutterMarker } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { locationItems } from "@/editor/lsp/navigation";
import { commands, type SpringBeanMarker } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { gutterIconMarkup } from "@/ui";
import { openTargets } from "./implementationGutter";
import { lspMarkerGutter, type PlacedMarker } from "./lspMarkerGutter";
import styles from "./LineMarkers.module.css";

/** Markers on lines of `doc`, left to right within a line. */
export function placeBeans(doc: Text, markers: readonly SpringBeanMarker[]): PlacedMarker<SpringBeanMarker>[] {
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

/** Java source documents of the project; library classes and virtual documents have no beans to find. */
export function springBeanGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "java") return [];
  return lspMarkerGutter(ctx, {
    request: (request, doc) => commands.lspSpringBeanMarkers(request, doc),
    refreshKind: "springBeanMarkers",
    place: placeBeans,
    marker: (marker) => new BeanMarker(marker),
    order: 51,
  });
}
