/**
 * Spring AOP gutter icons on Java documents: an advised method navigates to the advices applied
 * to it, an advice method to the methods it advises. One cancellable request per document answers
 * both directions (`lspSpringAopMarkers`); an advice's advised methods are unbounded, so its
 * marker only carries their count and asks for them on click (`lspSpringAopAdvised`). A server
 * without them means no icons. Advice rows say their kind and, when statically known, their order.
 */
import type { Extension, Text } from "@codemirror/state";
import { GutterMarker, type EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { locationItems } from "@/editor/lsp/navigation";
import { lspRequest } from "@/editor/lsp/lsp";
import {
  commands,
  isCancelled,
  nextRequestId,
  type Pos,
  type SpringAopAdviceKind,
  type SpringAopMarker,
  type SpringAopTarget,
} from "@/platform/ipc";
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

/** Markers on lines of `doc`, left to right within a line. An advice keeps its icon by its count. */
export function placeAopMarkers(doc: Text, markers: readonly SpringAopMarker[]): PlacedMarker<SpringAopMarker>[] {
  return markers
    .filter(
      (m) => m.range.start.line < doc.lines && (m.direction === "toAdvice" ? m.targets.length > 0 : m.targetCount > 0),
    )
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

/**
 * Tooltip and accessible name: what clicking does. A `toAdvice` marker names each advice with its
 * kind and order; a `toAdvised` marker only counts the methods the click will fetch.
 */
export function aopTooltip(marker: SpringAopMarker): string {
  // An advice's targets are fetched on click: its count says what the chooser will list.
  if (marker.direction === "toAdvised") return tx`Navigate to Advised Methods (${marker.targetCount} found)`;
  const head = tx("Navigate to AOP Advices");
  const rows = marker.targets.map((target) => {
    const detail = adviceDetail(target);
    return detail ? `${target.label} — ${detail}` : target.label;
  });
  return [head, ...rows].join("\n");
}

/** One target navigates; several open the chooser, advice rows saying their kind and order. */
export async function openAopTargets(marker: SpringAopMarker, anchor: { x: number; y: number }) {
  const targets = marker.targets.map((t) => ({ ...t.location, name: t.label }));
  const title = tx("Navigate to AOP Advices");
  await openTargets(targets, anchor, title, marker.name, async (locs) => {
    const items = await locationItems(locs);
    return items.map((item, i) => {
      const detail = adviceDetail(marker.targets[i]!);
      return detail ? { ...item, detail } : item;
    });
  });
}

/**
 * An advice's advised methods are fetched when its marker is clicked, not with the markers: one
 * navigates directly, several open the chooser by label. A failed or empty answer does nothing:
 * the icon is cleared by the marker refresh when the server itself went away.
 */
async function openAdvisedTargets(marker: SpringAopMarker, doc: number, pos: Pos, anchor: { x: number; y: number }) {
  let targets: SpringAopTarget[] | null;
  try {
    const request = nextRequestId();
    targets = await lspRequest(() => commands.lspSpringAopAdvised(request, doc, pos));
  } catch (e) {
    if (!isCancelled(e)) console.debug("[springAop]", e);
    return;
  }
  if (!targets?.length) return;
  const locs = targets.map((t) => ({ ...t.location, name: t.label }));
  await openTargets(locs, anchor, tx("Navigate to Advised Methods"), marker.name);
}

class AopMarker extends GutterMarker {
  readonly tooltip: string;
  readonly icon: string;

  constructor(
    readonly marker: SpringAopMarker,
    private readonly ctx: EditorDocContext,
    private readonly lineStart: number,
    private readonly view: EditorView,
  ) {
    super();
    this.tooltip = aopTooltip(marker);
    this.icon = marker.direction === "toAdvice" ? "gutter-spring-aop-to-advice" : "gutter-spring-aop-to-advised";
  }

  /**
   * The advice name's position now: the icon follows its line through edits, but the marker keeps
   * the range the server answered for, so the line's current text is what names the advice.
   */
  private advicePosition(): Pos | null {
    const line = this.view.state.doc.lineAt(this.lineStart);
    const col = line.text.indexOf(this.marker.name);
    return col < 0 ? null : { line: line.number - 1, col };
  }

  // The DOM holds the marker it navigates with, and the line its icon is on: both need a new
  // button when either changes.
  override eq(other: GutterMarker): boolean {
    return other instanceof AopMarker && other.marker === this.marker && other.lineStart === this.lineStart;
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
      const anchor = { x: rect.left, y: rect.bottom + 2 };
      // An advice's targets are fetched lazily; the marker request and its driver keep running.
      if (this.marker.direction === "toAdvice") void openAopTargets(this.marker, anchor);
      else {
        const pos = this.advicePosition();
        // The line no longer names the advice (renamed, or the icon outlived its line): the
        // marker refresh repaints.
        if (pos) void openAdvisedTargets(this.marker, this.ctx.doc, pos, anchor);
      }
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
    marker: (marker, lineStart, view) => new AopMarker(marker, ctx, lineStart, view),
    order: 52,
  });
}
