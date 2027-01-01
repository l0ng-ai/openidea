/**
 * The 3px change lane next to the line numbers (`gutterLaneMarkers`) and the
 * right-hand overview lane over the scrollbar (`scrollbarMarks`).
 */
import { EditorSelection, type EditorState, type Extension, type StateEffect } from "@codemirror/state";
import { foldedRanges, unfoldEffect } from "@codemirror/language";
import { EditorView, ViewPlugin, gutter, type ViewUpdate } from "@codemirror/view";
import { gutterLaneMarkers, scrollbarMarks, type ScrollbarMark } from "@/editor/api";
import { lockScrollbarCursor } from "@/ui/dragCursor";

export const changeLane: Extension = gutter({
  class: "cm-openidea-lane",
  markers: (view) => view.state.facet(gutterLaneMarkers),
});

const MAX_RENDERED = 4000;
const MIN_MARK_HEIGHT = { line: 3, thin: 2, full: 2 };

type Row = { top: number; height: number; mark: ScrollbarMark };

/** Whether two facet values describe the same marks, even when the arrays were rebuilt. */
function sameMarks(a: readonly ScrollbarMark[], b: readonly ScrollbarMark[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x !== y &&
      (x.from !== y.from ||
        x.to !== y.to ||
        x.color !== y.color ||
        x.kind !== y.kind ||
        x.tooltip !== y.tooltip ||
        x.priority !== y.priority)
    )
      return false;
  }
  return true;
}

/** How far (px) a click may miss a mark on the overview lane. */
const MARK_TOLERANCE = 6;

/** The mark nearest to `y` (by its top) among those within the tolerance. */
export function nearestMark<M extends { top: number; bottom: number }>(marks: readonly M[], y: number): M | null {
  let best: M | null = null;
  for (const m of marks) {
    if (y < m.top - MARK_TOLERANCE || y > m.bottom + MARK_TOLERANCE) continue;
    if (!best || Math.abs(m.top - y) < Math.abs(best.top - y)) best = m;
  }
  return best;
}

/** The smallest scrollbar thumb (`::-webkit-scrollbar-thumb` min-height in global.css). */
const MIN_THUMB = 32;

/**
 * Where the vertical scrollbar thumb of a scroller is, in px from the top of its track, or null
 * when nothing scrolls. The overview lane lies over the scrollbar, so its marks must not take
 * the pointer where the thumb is (#752).
 */
export function scrollbarThumb(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  minThumb = MIN_THUMB,
): { top: number; bottom: number } | null {
  const max = scrollHeight - clientHeight;
  // A pixel of range is WebKit rounding after a resize, not content to scroll to.
  if (max <= 1 || clientHeight <= 0) return null;
  const length = Math.min(clientHeight, Math.max(minThumb, (clientHeight * clientHeight) / scrollHeight));
  const top = (Math.min(Math.max(scrollTop, 0), max) / max) * (clientHeight - length);
  return { top, bottom: top + length };
}

/** Unfolds the folds hiding `pos` or the rest of its line (navigating to a mark shows it). */
export function unfoldAround(state: EditorState, pos: number): StateEffect<unknown>[] {
  const lineEnd = state.doc.lineAt(pos).to;
  const out: StateEffect<unknown>[] = [];
  foldedRanges(state).between(pos, lineEnd, (from, to) => {
    if (from <= lineEnd && to > pos) out.push(unfoldEffect.of({ from, to }));
  });
  return out;
}

class OverviewLane {
  dom: HTMLElement;
  private scroller: HTMLElement;
  private scheduled = false;
  /** Set while a resize burst is being coalesced; see [`scheduleMarksLater`]. */
  private markTimer: number | undefined;
  /** The rows key last written to the DOM, or null before the first write. */
  private lastRowsKey: string | null = null;
  /** The caret position last written to the DOM. */
  private lastCaretKey = "";
  /** Whether the next measure must walk the marks again instead of reusing the cached rows. */
  private needMarks = true;
  private markCache: {
    doc: EditorState["doc"];
    facet: readonly ScrollbarMark[];
    contentHeight: number;
    unit: "px" | "%";
    laneHeight: number;
    rows: Row[];
    key: string;
  } | null = null;
  private caretEl: HTMLElement | null = null;
  /** The last pointer position over the editor, to re-check the thumb when it scrolls. */
  private pointer: { x: number; y: number } | null = null;
  /**
   * The scrollbar thumb, drawn and dragged by the lane: the native scrollbar is hidden, so a
   * press on this strip stays here instead of reaching the text layer as a text drag.
   */
  private thumb: HTMLElement;
  private lastThumbHeight = -1;
  private endThumbDrag?: () => void;

  constructor(private view: EditorView) {
    this.scroller = view.scrollDOM;
    this.dom = document.createElement("div");
    this.dom.className = "cm-openidea-overview";
    this.dom.setAttribute("aria-hidden", "true");
    this.thumb = document.createElement("div");
    this.thumb.className = "cm-openidea-overviewThumb";
    this.dom.addEventListener("mousedown", this.onMouseDown);
    this.thumb.addEventListener("mousedown", this.onThumbMouseDown);
    view.dom.addEventListener("mousemove", this.onPointerMove);
    view.dom.addEventListener("mouseleave", this.onPointerLeave);
    this.scroller.addEventListener("scroll", this.onScroll, { passive: true });
    view.dom.appendChild(this.dom);
    this.schedule();
  }

  update(u: ViewUpdate) {
    // A window resize reaches the editor once per frame: keep the thumb current, which is one
    // measure, and coalesce the mark maths that walks every mark's line block.
    if (u.geometryChanged) {
      this.scheduleThumb();
      this.scheduleMarksLater();
      return;
    }
    if (u.docChanged || u.heightChanged || u.viewportChanged) {
      this.schedule(true);
      return;
    }
    if (!sameMarks(u.startState.facet(scrollbarMarks), u.state.facet(scrollbarMarks))) this.schedule(true);
    else if (u.selectionSet) this.schedule(false);
  }

  /** Recomputes the marks once a resize burst has stopped instead of on every step of it. */
  private scheduleMarksLater() {
    this.markTimer ??= window.setTimeout(() => {
      this.markTimer = undefined;
      this.schedule(true);
    }, 120);
  }

  private schedule(full = true) {
    this.needMarks ||= full;
    if (this.scheduled) return;
    this.scheduled = true;
    this.view.requestMeasure({
      key: this,
      read: (view) => {
        this.scheduled = false;
        const rebuild = this.needMarks;
        this.needMarks = false;
        const laneHeight = this.scroller.clientHeight;
        const bottomInset = Math.max(0, this.scroller.offsetHeight - laneHeight);
        const len = view.state.doc.length;
        // The document itself, without the scroll-past-end padding that follows the editor height.
        const contentHeight = Math.max(view.lineBlockAt(len).bottom, 1);
        // A long document maps onto the lane proportionally: positions in % of the lane
        // stay valid while the window resizes, so a live resize rewrites nothing.
        const fit = contentHeight <= laneHeight;
        const scale = fit ? 1 : laneHeight / contentHeight;
        const unit = fit ? "px" : "%";
        const pos = (y: number) => (fit ? Math.floor(y) : +((y / contentHeight) * 100).toFixed(3));
        const marks = view.state.facet(scrollbarMarks);
        const cache = this.markCache;
        let rows: Row[];
        let rowsKey: string;
        if (
          !rebuild &&
          cache !== null &&
          cache.doc === view.state.doc &&
          sameMarks(cache.facet, marks) &&
          cache.contentHeight === contentHeight &&
          cache.unit === unit &&
          cache.laneHeight === laneHeight &&
          this.markTimer === undefined
        ) {
          rows = cache.rows;
          rowsKey = cache.key;
          cache.facet = marks;
        } else {
          const byKey = new Map<string, Row>();
          for (const m of marks) {
            if (byKey.size > MAX_RENDERED) break;
            const from = Math.min(Math.max(0, m.from), len);
            const to = Math.min(Math.max(from, m.to ?? from), len);
            const a = view.lineBlockAt(from);
            const b = to === from ? a : view.lineBlockAt(to);
            // Marks landing on the same lane pixel collapse into one.
            const px = Math.floor(a.top * scale);
            const top = pos(a.top);
            // A `full` mark runs from the top of its first line to the top of its last, as IDEA's
            // error stripe (EditorMarkupModelImpl.offsetsToYPositions): one line is a min-height dash.
            const span = (m.kind === "full" ? b.top : b.bottom) - a.top;
            const height = fit ? Math.round(span) : +((span / contentHeight) * 100).toFixed(3);
            const cell = `${px}:${m.color}:${m.kind ?? "line"}`;
            const prev = byKey.get(cell);
            if (!prev || (m.priority ?? 0) > (prev.mark.priority ?? 0) || height > prev.height)
              byKey.set(cell, { top: prev?.top ?? top, height: Math.max(height, prev?.height ?? 0), mark: m });
          }
          rows = [...byKey.values()].sort((x, y) => (x.mark.priority ?? 0) - (y.mark.priority ?? 0));
          rowsKey = JSON.stringify([
            unit,
            laneHeight,
            rows.map((r) => [
              r.top,
              r.height,
              r.mark.from,
              r.mark.to ?? r.mark.from,
              r.mark.color,
              r.mark.kind ?? "line",
              r.mark.tooltip ?? "",
              r.mark.priority ?? 0,
            ]),
          ]);
          this.markCache = { doc: view.state.doc, facet: marks, contentHeight, unit, laneHeight, rows, key: rowsKey };
        }
        const caret = pos(view.lineBlockAt(view.state.selection.main.head).top);
        return { rows, rowsKey, caret, unit, bottomInset };
      },
      write: ({ rows, rowsKey, caret, unit, bottomInset }) => {
        this.dom.style.bottom = `${bottomInset}px`;
        if (rowsKey !== this.lastRowsKey) {
          this.lastRowsKey = rowsKey;
          const frag = document.createDocumentFragment();
          for (const r of rows) {
            const el = document.createElement("div");
            const kind = r.mark.kind ?? "line";
            const minHeight = `${MIN_MARK_HEIGHT[kind]}px`;
            el.className =
              kind === "line"
                ? "cm-openidea-overviewMark"
                : `cm-openidea-overviewMark cm-openidea-overviewMark-${kind}`;
            // Keep the minimum-height dash visible at the bottom, including during resize.
            el.style.top = `clamp(0px, ${r.top}${unit}, calc(100% - ${minHeight}))`;
            el.style.minHeight = minHeight;
            el.style.height = `${r.height}${unit}`;
            el.style.background = r.mark.color;
            el.dataset.pos = String(r.mark.from);
            if (r.mark.tooltip) el.title = r.mark.tooltip;
            frag.appendChild(el);
          }
          if (!this.caretEl) {
            this.caretEl = document.createElement("div");
            this.caretEl.className = "cm-openidea-overviewCaret";
          }
          frag.appendChild(this.caretEl);
          frag.appendChild(this.thumb);
          this.dom.replaceChildren(frag);
          this.lastCaretKey = "";
        }
        const caretKey = `${caret}${unit}`;
        if (this.caretEl && caretKey !== this.lastCaretKey) {
          this.caretEl.style.top = `${caret}${unit}`;
          this.lastCaretKey = caretKey;
        }
      },
    });
    this.scheduleThumb();
  }

  private scheduleThumb() {
    this.view.requestMeasure({
      key: this.thumb,
      read: () => {
        const s = this.scroller;
        const bottomInset = Math.max(0, s.offsetHeight - s.clientHeight);
        const thumb = scrollbarThumb(s.scrollTop, s.scrollHeight, s.clientHeight);
        // The lane starts at the top of the editor, the scrollbar at the top of the scroller.
        const scrollerRect = s.getBoundingClientRect();
        const laneRect = this.dom.getBoundingClientRect();
        const offset = scrollerRect.top - laneRect.top;
        const p = this.pointer;
        const over =
          !!p &&
          !!thumb &&
          !this.endThumbDrag &&
          p.x >= laneRect.left + 6 &&
          p.x <= laneRect.right &&
          p.y - scrollerRect.top >= thumb.top &&
          p.y - scrollerRect.top <= thumb.bottom;
        // The drawn thumb matches the geometry the drag maps onto, so the pointer keeps its grip.
        return {
          thumb: thumb && { top: thumb.top + offset, height: thumb.bottom - thumb.top },
          over,
          bottomInset,
          checkPassThrough: !!p && !this.endThumbDrag,
        };
      },
      write: ({ thumb, over, bottomInset, checkPassThrough }) => {
        this.dom.style.bottom = `${bottomInset}px`;
        this.thumb.style.display = thumb ? "" : "none";
        if (checkPassThrough) this.dom.classList.toggle("cm-openidea-overview-onThumb", over);
        if (!thumb) return;
        this.thumb.style.transform = `translateY(${thumb.top}px)`;
        if (thumb.height !== this.lastThumbHeight) {
          this.lastThumbHeight = thumb.height;
          this.thumb.style.height = `${thumb.height}px`;
        }
      },
    });
  }

  /**
   * Over the thumb the marks let the pointer through, so the thumb can be dragged even where a
   * mark covers it (a new file is one mark the height of the lane, #752).
   */
  private updateThumbPassThrough() {
    const p = this.pointer;
    let over = false;
    if (p) {
      const lane = this.dom.getBoundingClientRect();
      const s = this.scroller;
      const thumb = scrollbarThumb(s.scrollTop, s.scrollHeight, s.clientHeight);
      const y = p.y - s.getBoundingClientRect().top;
      over = !!thumb && p.x >= lane.left + 6 && p.x <= lane.right && y >= thumb.top && y <= thumb.bottom;
    }
    this.dom.classList.toggle("cm-openidea-overview-onThumb", over);
  }

  private onPointerMove = (e: MouseEvent) => {
    this.pointer = { x: e.clientX, y: e.clientY };
    // A thumb drag in progress keeps the marks out of the way until the button is released.
    if (e.buttons === 0) this.updateThumbPassThrough();
  };

  private onPointerLeave = () => {
    this.pointer = null;
    this.updateThumbPassThrough();
  };

  private onScroll = () => {
    this.scheduleThumb();
  };

  /** The thumb's own press: drag it, keeping the button state inside the lane. */
  private onThumbMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const s = this.scroller;
    const thumb = scrollbarThumb(s.scrollTop, s.scrollHeight, s.clientHeight);
    if (!thumb) return;
    this.endThumbDrag?.();
    const unlock = lockScrollbarCursor();
    const startY = e.clientY;
    const startTop = s.scrollTop;
    const travel = s.scrollHeight - s.clientHeight;
    // The distance the thumb can move: the track minus the thumb itself.
    const track = Math.max(1, s.clientHeight - (thumb.bottom - thumb.top));
    const onMove = (ev: MouseEvent) => {
      s.scrollTop = startTop + ((ev.clientY - startY) * travel) / track;
    };
    const onUp = (event?: MouseEvent | PointerEvent | FocusEvent) => {
      if (event?.type === "mouseup" && (event as MouseEvent).button !== 0) return;
      if (event?.type === "pointercancel" && (event as PointerEvent).pointerType !== "mouse") return;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
      window.removeEventListener("pointercancel", onUp);
      this.endThumbDrag = undefined;
      unlock();
      this.updateThumbPassThrough();
    };
    this.endThumbDrag = onUp;
    window.addEventListener("blur", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  private onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const lane = this.dom.getBoundingClientRect();
    const s = this.scroller;
    const thumb = scrollbarThumb(s.scrollTop, s.scrollHeight, s.clientHeight);
    // The right side of the lane is the dedicated vertical scrollbar track (#9729):
    // pressing there either drags the thumb or pages the editor, never jumping to a mark.
    if (e.clientX >= lane.left + 6) {
      e.preventDefault();
      if (!thumb) return;
      const y = e.clientY - s.getBoundingClientRect().top;
      if (y >= thumb.top && y <= thumb.bottom) {
        this.onThumbMouseDown(e);
      } else if (y < thumb.top) {
        s.scrollTop -= s.clientHeight;
      } else {
        s.scrollTop += s.clientHeight;
      }
      return;
    }
    const marks = [...this.dom.querySelectorAll<HTMLElement>(".cm-openidea-overviewMark")].map((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, pos: Number(el.dataset.pos) };
    });
    const hit = nearestMark(marks, e.clientY);
    if (!hit) {
      // Above / below the thumb pages the editor, like the native track it replaces.
      e.preventDefault();
      if (!thumb) return;
      const y = e.clientY - s.getBoundingClientRect().top;
      if (y < thumb.top) s.scrollTop -= s.clientHeight;
      else if (y > thumb.bottom) s.scrollTop += s.clientHeight;
      return;
    }
    e.preventDefault();
    const state = this.view.state;
    const pos = Math.min(hit.pos, state.doc.length);
    this.view.dispatch({
      selection: EditorSelection.cursor(pos),
      effects: [...unfoldAround(state, pos), EditorView.scrollIntoView(pos, { y: "center" })],
      userEvent: "select.overview",
    });
    this.view.focus();
  };

  destroy() {
    this.endThumbDrag?.();
    if (this.markTimer !== undefined) window.clearTimeout(this.markTimer);
    this.dom.removeEventListener("mousedown", this.onMouseDown);
    this.thumb.removeEventListener("mousedown", this.onThumbMouseDown);
    this.view.dom.removeEventListener("mousemove", this.onPointerMove);
    this.view.dom.removeEventListener("mouseleave", this.onPointerLeave);
    this.scroller.removeEventListener("scroll", this.onScroll);
    this.dom.remove();
  }
}

export const overviewLane: Extension = [
  ViewPlugin.define((view) => new OverviewLane(view)),
  EditorView.editorAttributes.of({ class: "cm-openidea-withOverview" }),
];
