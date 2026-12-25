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
import { dedupeLocations, locationItems } from "@/editor/lsp/navigation";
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
    .map((marker) => {
      const line = doc.line(marker.range.start.line + 1);
      return { marker, pos: line.from + Math.min(marker.range.start.col, line.length) };
    });
}

/** An advice row's detail: its kind and, when known, the Spring order. */
export function adviceDetail(target: SpringAopTarget): string | null {
  const parts: string[] = [];
  if (target.adviceKind) parts.push(tx(KIND_LABELS[target.adviceKind]));
  if (target.order !== null) parts.push(tx`order ${target.order}`);
  return parts.length ? parts.join(" · ") : null;
}

type AopMarkers = readonly [SpringAopMarker, ...SpringAopMarker[]];

/** A `toAdvice` target's row: the advice, then its kind and order. */
function adviceRow(target: SpringAopTarget): string {
  const detail = adviceDetail(target);
  return detail ? `${target.label} — ${detail}` : target.label;
}

/**
 * Tooltip and accessible name: what clicking does. A `toAdvice` marker names each advice with its
 * kind and order; a `toAdvised` marker only counts the methods the click will fetch. Markers
 * sharing the icon prefix each advice with the method it applies to, and add up their counts.
 */
export function aopTooltip(markers: AopMarkers): string {
  const [first] = markers;
  // An advice's targets are fetched on click: its count says what the chooser will list.
  if (first.direction === "toAdvised") {
    const count = markers.reduce((n, m) => n + m.targetCount, 0);
    return tx`Navigate to Advised Methods (${count} found)`;
  }
  const head = tx("Navigate to AOP Advices");
  const rows =
    markers.length === 1
      ? first.targets.map(adviceRow)
      : markers.flatMap((m) => m.targets.map((t) => `${m.name}: ${adviceRow(t)}`));
  return [head, ...rows].join("\n");
}

/** One target navigates; several open the chooser, advice rows saying their kind and order. */
async function openAopTargets(markers: AopMarkers, anchor: { x: number; y: number }, isCurrent: () => boolean) {
  const rows = markers.flatMap((m) => m.targets.map((target) => ({ name: m.name, target })));
  const targets = rows.map(({ target }) => ({ ...target.location, name: target.label }));
  const merged = markers.length > 1;
  const title = tx("Navigate to AOP Advices");
  await openTargets(targets, anchor, title, markers.map((m) => m.name).join(", "), {
    targetKind: "aopAdvice",
    items: async (locs) => {
      const items = await locationItems(locs);
      return items.map((item, i) => {
        const { name, target } = rows[i]!;
        const detail = [merged ? name : null, adviceDetail(target)].filter(Boolean).join(" · ");
        return detail ? { ...item, detail } : item;
      });
    },
    isCurrent,
  });
}

/**
 * An advice's advised methods are fetched when its marker is clicked, not with the markers: one
 * navigates directly, several open the chooser by label. Advices sharing the icon are asked
 * together. A failed lookup leaves the others' methods. An edit or a closed editor invalidates
 * the click, even when the targets have returned and the chooser is still loading.
 */
async function openAdvisedTargets(
  advices: readonly { marker: SpringAopMarker; pos: Pos }[],
  doc: number,
  anchor: { x: number; y: number },
  isCurrent: () => boolean,
) {
  const answers = await Promise.allSettled(
    advices.map(({ pos }) => {
      const request = nextRequestId();
      return lspRequest(() => commands.lspSpringAopAdvised(request, doc, pos), isCurrent);
    }),
  );
  if (!isCurrent()) return;
  const targets: SpringAopTarget[] = [];
  for (const answer of answers) {
    if (answer.status === "fulfilled") targets.push(...(answer.value ?? []));
    else if (isCancelled(answer.reason)) return;
    else console.debug("[springAop]", answer.reason);
  }
  if (!targets.length) return;
  const locs = dedupeLocations(targets.map((t) => ({ ...t.location, name: t.label })));
  await openTargets(locs, anchor, tx("Navigate to Advised Methods"), advices.map((a) => a.marker.name).join(", "), {
    targetKind: "advisedMethod",
    isCurrent,
  });
}

// Character.isJavaIdentifierPart, including currency, connector and identifier-ignorable characters.
const javaIdentifierPart = String.raw`[\p{L}\p{Nl}\p{Sc}\p{Pc}\p{Nd}\p{Mc}\p{Mn}\p{Cf}\x00-\x08\x0e-\x1b\x7f-\x9f]`;
const endsInIdentifierPart = new RegExp(javaIdentifierPart + "$", "u");
const startsWithIdentifierPart = new RegExp("^" + javaIdentifierPart, "u");

/** Use the mapped server offset, and drop a stale marker when its identifier changed. */
function advicePosition(doc: Text, { marker, pos }: PlacedMarker<SpringAopMarker>): Pos | null {
  const line = doc.lineAt(pos);
  const col = pos - line.from;
  const end = col + marker.name.length;
  if (
    line.text.slice(col, end) !== marker.name ||
    endsInIdentifierPart.test(line.text.slice(0, col)) ||
    startsWithIdentifierPart.test(line.text.slice(end))
  )
    return null;
  return { line: line.number - 1, col };
}

class AopMarker extends GutterMarker {
  readonly tooltip: string;
  readonly icon: string;
  private readonly markers: AopMarkers;

  constructor(
    private readonly placements: readonly [PlacedMarker<SpringAopMarker>, ...PlacedMarker<SpringAopMarker>[]],
    private readonly ctx: EditorDocContext,
    private readonly view: EditorView,
  ) {
    super();
    const [first, ...rest] = placements;
    this.markers = [first.marker, ...rest.map((p) => p.marker)];
    this.tooltip = aopTooltip(this.markers);
    this.icon = first.marker.direction === "toAdvice" ? "gutter-spring-aop-to-advice" : "gutter-spring-aop-to-advised";
  }

  // The DOM holds the markers it navigates with, and the line its icon is on: both need a new
  // button when either changes.
  override eq(other: GutterMarker): boolean {
    return (
      other instanceof AopMarker &&
      other.placements.length === this.placements.length &&
      other.placements.every((p, i) => p.pos === this.placements[i]!.pos && p.marker === this.placements[i]!.marker)
    );
  }

  override toDOM(): Node {
    const button = document.createElement("button");
    button.type = "button";
    button.className = styles.stubMarker ?? "";
    button.dataset.springAop = this.markers[0].direction;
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
      const text = this.view.state.doc;
      const isCurrent = () => this.view.state.doc === text && this.view.dom.isConnected;
      // An advice's targets are fetched lazily; the marker request and its driver keep running.
      if (this.markers[0].direction === "toAdvice") void openAopTargets(this.markers, anchor, isCurrent);
      else {
        // A line that no longer names an advice (renamed, or the icon outlived its line) drops
        // it: the marker refresh repaints.
        const advices = this.placements.flatMap((placement) => {
          const pos = advicePosition(text, placement);
          return pos ? [{ marker: placement.marker, pos }] : [];
        });
        if (advices.length) void openAdvisedTargets(advices, this.ctx.doc, anchor, isCurrent);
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
    kind: (marker) => marker.direction,
    marker: (placements, view) => new AopMarker(placements, ctx, view),
    order: 52,
  });
}
