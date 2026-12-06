/**
 * Spring AOP gutter icons on Java documents: an advised method navigates to the advices applied
 * to it, an advice method to the methods it advises. One cancellable request per document answers
 * both directions (`lspSpringAopMarkers`); a server without them means no icons. Advice rows say
 * their kind and, when statically known, their order.
 */
import type { Extension, Text } from "@codemirror/state";
import { GutterMarker } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { locationItems } from "@/editor/lsp/navigation";
import { commands, type SpringAopAdviceKind, type SpringAopMarker, type SpringAopTarget } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { gutterIconMarkup } from "@/ui";
import { openTargets } from "./implementationGutter";
import { lspMarkerGutter, type PlacedMarker } from "./lspMarkerGutter";
import styles from "./LineMarkers.module.css";

/** The advice kinds as the tooltip and chooser name them. */
const KIND_LABELS: Record<SpringAopAdviceKind, string> = {
  before: "Before advice",
  after: "After advice",
  afterReturning: "After returning advice",
  afterThrowing: "After throwing advice",
  around: "Around advice",
};

/** Markers on lines of `doc`, left to right within a line. */
export function placeAopMarkers(doc: Text, markers: readonly SpringAopMarker[]): PlacedMarker<SpringAopMarker>[] {
  return markers
    .filter((m) => m.range.start.line < doc.lines && m.targets.length)
    .sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.col - b.range.start.col)
    .map((marker) => ({ marker, pos: doc.line(marker.range.start.line + 1).from }));
}

/** An advice row's detail: its kind and, when known, the Spring order. */
export function adviceDetail(target: SpringAopTarget): string | null {
  const parts: string[] = [];
  if (target.adviceKind) parts.push(tx(KIND_LABELS[target.adviceKind]));
  if (target.order !== null) parts.push(tx`order ${target.order}`);
  return parts.length ? parts.join(" · ") : null;
}

/** Tooltip and accessible name: what clicking does, then each target, an advice with its kind and order. */
export function aopTooltip(marker: SpringAopMarker): string {
  const head = marker.direction === "toAdvice" ? tx("Navigate to AOP Advices") : tx("Navigate to Advised Methods");
  const rows = marker.targets.map((target) => {
    if (marker.direction !== "toAdvice") return target.label;
    const detail = adviceDetail(target);
    return detail ? `${target.label} — ${detail}` : target.label;
  });
  return [head, ...rows].join("\n");
}

/** One target navigates; several open the chooser, advice rows saying their kind and order. */
export async function openAopTargets(marker: SpringAopMarker, anchor: { x: number; y: number }) {
  const targets = marker.targets.map((t) => ({ ...t.location, name: t.label }));
  const title = marker.direction === "toAdvice" ? tx("Navigate to AOP Advices") : tx("Navigate to Advised Methods");
  await openTargets(targets, anchor, title, marker.name, async (locs) => {
    const items = await locationItems(locs);
    if (marker.direction !== "toAdvice") return items;
    return items.map((item, i) => {
      const detail = adviceDetail(marker.targets[i]!);
      return detail ? { ...item, detail } : item;
    });
  });
}

class AopMarker extends GutterMarker {
  readonly tooltip: string;
  readonly icon: string;

  constructor(readonly marker: SpringAopMarker) {
    super();
    this.tooltip = aopTooltip(marker);
    this.icon = marker.direction === "toAdvice" ? "gutter-spring-aop-to-advice" : "gutter-spring-aop-to-advised";
  }

  // The DOM holds the marker it navigates with: other targets need a new button.
  override eq(other: GutterMarker): boolean {
    return other instanceof AopMarker && other.marker === this.marker;
  }

  override toDOM(): Node {
    const button = document.createElement("button");
    button.type = "button";
    button.className = styles.stubMarker ?? "";
    button.dataset.springAop = this.marker.direction;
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
      void openAopTargets(this.marker, { x: rect.left, y: rect.bottom + 2 });
    });
    return button;
  }
}

/** Java source documents of the project; library classes and virtual documents have no aspects to find. */
export function springAopGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "java") return [];
  return lspMarkerGutter(ctx, {
    request: (request, doc) => commands.lspSpringAopMarkers(request, doc),
    refreshKind: "springAopMarkers",
    place: placeAopMarkers,
    marker: (marker) => new AopMarker(marker),
    order: 52,
  });
}
