/**
 * Spring bean gutter icons on Java documents: an injection point navigates to the beans it
 * receives, a bean declaration to the injection points that receive it. One cancellable request
 * per document answers both directions (`lspSpringBeanMarkers`); the source is whichever attached
 * server provides them, and none means no icons. Asked again after edits, when the server says
 * the bean model changed (other files edited, a re-import) and when a server settles. The
 * injection points of one line (a constructor's parameters) share one icon.
 */
import type { Extension, Text } from "@codemirror/state";
import { GutterMarker } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { locationItems } from "@/editor/lsp/navigation";
import { commands, type SpringBeanMarker, type SpringBeanTarget } from "@/platform/ipc";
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
    .map((marker) => {
      const line = doc.line(marker.range.start.line + 1);
      return { marker, pos: line.from + Math.min(marker.range.start.col, line.length) };
    });
}

/** The markers' names, as the tooltip and the chooser title name them. */
const names = (markers: readonly SpringBeanMarker[]) => markers.map((m) => m.name).join(", ");

/** A target's row: its label, then whether it is only a candidate. */
const targetRow = (t: SpringBeanTarget) => (t.resolution === "candidate" ? `${t.label} — ${tx("candidate")}` : t.label);

/**
 * Tooltip and accessible name: what clicking does, then each target. Markers sharing the icon (the
 * parameters of one constructor) prefix each target with the name it is injected into.
 */
export function beanTooltip(markers: readonly [SpringBeanMarker, ...SpringBeanMarker[]]): string {
  const [first] = markers;
  const head =
    first.direction === "toBean"
      ? tx`Navigate to the beans injected into ${names(markers)}`
      : tx`Navigate to the injection points of ${names(markers)}`;
  const rows =
    markers.length === 1
      ? first.targets.map(targetRow)
      : markers.flatMap((m) => m.targets.map((t) => `${m.name}: ${targetRow(t)}`));
  return [head, ...rows].join("\n");
}

/**
 * One target navigates; several open the chooser, each row saying whether it is only a candidate
 * and, when markers share the icon, which name it is injected into.
 */
export async function openBeanTargets(
  markers: readonly [SpringBeanMarker, ...SpringBeanMarker[]],
  anchor: { x: number; y: number },
) {
  const [first] = markers;
  const merged = markers.length > 1;
  const rows = markers.flatMap((m) => m.targets.map((target) => ({ name: m.name, target })));
  const targets = rows.map(({ target }) => ({ ...target.location, name: target.label }));
  const n = targets.length;
  const title =
    first.direction === "toBean"
      ? tx`Choose Bean for ${names(markers)} (${n} found)`
      : tx`Choose Injection Point of ${names(markers)} (${n} found)`;
  const candidates = [...new Set(rows.filter((r) => r.target.resolution === "candidate").map((r) => r.target.label))];
  // Pinned to Find, candidates must not read as certain usages.
  const note = candidates.length ? tx`Candidates, not certain: ${candidates.join(", ")}` : undefined;
  await openTargets(
    targets,
    anchor,
    title,
    names(markers),
    async (locs) => {
      const items = await locationItems(locs);
      return items.map((item, i) => {
        const { name, target } = rows[i]!;
        const parts = [merged ? name : null, target.resolution === "candidate" ? tx("candidate") : null];
        const detail = parts.filter(Boolean).join(" · ");
        return detail ? { ...item, detail } : item;
      });
    },
    note,
  );
}

class BeanMarker extends GutterMarker {
  readonly tooltip: string;
  readonly icon: string;

  constructor(readonly markers: readonly [SpringBeanMarker, ...SpringBeanMarker[]]) {
    super();
    this.tooltip = beanTooltip(markers);
    this.icon = markers[0].direction === "toBean" ? "gutter-spring-to-bean" : "gutter-spring-to-injection-point";
  }

  // The DOM holds the markers it navigates with: other targets need a new button.
  override eq(other: GutterMarker): boolean {
    return (
      other instanceof BeanMarker &&
      other.markers.length === this.markers.length &&
      other.markers.every((m, i) => m === this.markers[i])
    );
  }

  override toDOM(): Node {
    const button = document.createElement("button");
    button.type = "button";
    button.className = styles.stubMarker ?? "";
    button.dataset.springBean = this.markers[0].direction;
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
      void openBeanTargets(this.markers, { x: rect.left, y: rect.bottom + 2 });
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
    // A constructor's parameters share one icon, as a field's beans do.
    kind: (marker) => marker.direction,
    marker: ([first, ...rest]) => new BeanMarker([first.marker, ...rest.map((p) => p.marker)]),
    order: 51,
  });
}
