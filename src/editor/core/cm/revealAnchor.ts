/**
 * Keeps a revealed line where the reveal put it while the editor's layout settles: IntelliJ
 * applies its inlay hints, code vision ("N usages") and rendered docs inside
 * `EditorScrollingPositionKeeper`, which keeps the caret line's place on screen. A file opened
 * at a line (Jump to Source, Go to Declaration) gets those block widgets after the first
 * scroll, and without this they push the line down the viewport.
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

export const revealAnchor = ViewPlugin.fromClass(
  class {
    private pin: { pos: number; y: "center" | "nearest"; until: number } | null = null;
    private scheduled = false;
    private readonly release = () => {
      this.pin = null;
    };
    private readonly events = ["wheel", "mousedown", "touchstart", "keydown"] as const;

    constructor(readonly view: EditorView) {
      // The overview scrollbar is outside scrollDOM and consumes the thumb press.
      for (const type of this.events) view.dom.addEventListener(type, this.release, { passive: true, capture: true });
    }

    update(update: ViewUpdate) {
      for (const tr of update.transactions)
        for (const effect of tr.effects)
          if (effect.is(keepRevealed)) this.pin = { ...effect.value, until: Date.now() + KEEP_MS };
      const pin = this.pin;
      if (!pin) return;
      if (Date.now() > pin.until) return this.release();
      if (update.docChanged) pin.pos = update.changes.mapPos(pin.pos);
      // Another selection (the user's, or a later navigation) ends it.
      if (update.transactions.some((tr) => tr.selection && !tr.effects.some((e) => e.is(keepRevealed))))
        return this.release();
      if (!update.heightChanged || this.scheduled) return;
      // Dispatching is not allowed inside an update: right after it.
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        if (this.pin) this.view.dispatch({ effects: EditorView.scrollIntoView(this.pin.pos, { y: this.pin.y }) });
      });
    }

    destroy() {
      for (const type of this.events) this.view.dom.removeEventListener(type, this.release, true);
    }
  },
);
