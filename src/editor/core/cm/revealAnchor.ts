/**
 * Keeps a revealed line where the reveal put it while the editor's layout settles: IntelliJ
 * applies its inlay hints, code vision ("N usages") and rendered docs inside
 * `EditorScrollingPositionKeeper`, which keeps the caret line's place on screen. A file opened
 * at a line (Jump to Source, Go to Declaration) gets those block widgets after the first
 * scroll, and without this they push the line down the viewport.
 *
 * The line keeps its distance from the top of the viewport as measured after the reveal's scroll,
 * so the editor getting shorter (the bottom breadcrumbs arriving) does not move it either.
 *
 * The line stays put until the user scrolls, clicks or types in the editor, or the selection
 * moves; after {@link KEEP_MS} the layout counts as settled.
 */
import { StateEffect } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/** Dispatched with a reveal's scroll: keep `pos` at `y` while the layout settles. */
export const keepRevealed = StateEffect.define<{ pos: number; y: "center" | "nearest" }>({
  map: (value, changes) => ({ ...value, pos: changes.mapPos(value.pos) }),
});

const KEEP_MS = 10_000;

/** The top and bottom of the text at `pos`, from the top of the editor's viewport. */
function textAt(view: EditorView, pos: number) {
  const rect = view.coordsAtPos(pos, 1);
  if (!rect) return null;
  const top = view.scrollDOM.getBoundingClientRect().top;
  return { top: rect.top - top, bottom: rect.bottom - top };
}

type Pin = {
  pos: number;
  y: "center" | "nearest";
  until: number;
  /** The reveal's own scroll is applied: scroll events from here on are measured. */
  scrolled: boolean;
  /** Where the reveal put the text, from the top of the viewport. */
  offset: number | null;
};

export const revealAnchor = ViewPlugin.fromClass(
  class {
    private pin: Pin | null = null;
    private scheduled = false;
    /** A height changed while an offset measurement was pending: that reading is stale. */
    private heightChangedSinceCapture = false;
    private readonly release = () => {
      this.pin = null;
    };
    private readonly events = ["wheel", "mousedown", "touchstart", "keydown"] as const;
    // User scrolls release the pin first, so a scroll while pinned is the reveal's (or a restore's).
    private readonly capture = () => {
      const pin = this.pin;
      // Centering again in a viewport that changed height moves the line; "nearest" only scrolls when it must.
      if (!pin?.scrolled || pin.y !== "center") return;
      this.heightChangedSinceCapture = false;
      this.view.requestMeasure({
        key: this.capture,
        read: (view) => {
          const text = textAt(view, pin.pos);
          // Only a place the text is fully visible in is worth keeping.
          return text && text.top >= 0 && text.bottom <= view.scrollDOM.clientHeight ? text.top : null;
        },
        write: (offset) => {
          if (this.pin === pin && !this.heightChangedSinceCapture) pin.offset = offset;
        },
      });
    };

    constructor(readonly view: EditorView) {
      // The overview scrollbar is outside scrollDOM and consumes the thumb press.
      for (const type of this.events) view.dom.addEventListener(type, this.release, { passive: true, capture: true });
      view.scrollDOM.addEventListener("scroll", this.capture, { passive: true });
    }

    update(update: ViewUpdate) {
      for (const tr of update.transactions)
        for (const effect of tr.effects)
          if (effect.is(keepRevealed)) {
            const pin: Pin = { ...effect.value, until: Date.now() + KEEP_MS, scrolled: false, offset: null };
            this.pin = pin;
            // CodeMirror applies a scroll target once the measure requests are done: a scroll event
            // before this write belongs to an earlier scroll.
            this.view.requestMeasure({ read: () => null, write: () => void (pin.scrolled = true) });
          }
      const pin = this.pin;
      if (!pin) return;
      if (Date.now() > pin.until) return this.release();
      if (update.docChanged) pin.pos = update.changes.mapPos(pin.pos);
      // Another selection (the user's, or a later navigation) ends it.
      if (update.transactions.some((tr) => tr.selection && !tr.effects.some((e) => e.is(keepRevealed))))
        return this.release();
      if (!update.heightChanged) return;
      this.heightChangedSinceCapture = true;
      if (this.scheduled) return;
      // Dispatching is not allowed inside an update: right after it.
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        const pin = this.pin;
        if (!pin) return;
        const text = pin.offset === null ? null : textAt(this.view, pin.pos);
        // Back where the reveal put it, if it still fits: the viewport may have changed height since.
        if (pin.offset !== null && text && pin.offset + text.bottom - text.top <= this.view.scrollDOM.clientHeight) {
          this.view.scrollDOM.scrollTop += text.top - pin.offset;
          // Sideways, CodeMirror keeps it clear of the gutters as before; vertically it is in view already.
          this.view.dispatch({ effects: EditorView.scrollIntoView(pin.pos, { y: "nearest" }) });
        } else this.view.dispatch({ effects: EditorView.scrollIntoView(pin.pos, { y: pin.y }) });
      });
    }

    destroy() {
      for (const type of this.events) this.view.dom.removeEventListener(type, this.release, true);
      this.view.scrollDOM.removeEventListener("scroll", this.capture);
    }
  },
);
