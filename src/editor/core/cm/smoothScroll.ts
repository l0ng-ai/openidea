import { EditorView } from "@codemirror/view";

/**
 * How long a navigation scroll of `distance` px animates, as IntelliJ's editor navigation does
 * (`ScrollingModelImpl`): no animation for a line or less, growing to 100 ms at eleven lines and
 * never longer, however far it goes.
 */
export function navigationScrollDuration(distance: number, lineHeight: number): number {
  if (!(lineHeight > 0)) return 0;
  return Math.round(Math.min(Math.max((distance / lineHeight - 1) / 10, 0), 1) * 100);
}

/** How many frames the position must stay put after a scroll before it is left alone. */
const RESTING_FRAMES = 10;
/** Input with which the user scrolls on their own, which a scroll still under way gives way to. */
const USER_SCROLLS = ["wheel", "pointerdown", "touchstart"] as const;

export interface SmoothScrollOptions {
  /** The element that scrolls: the view's own scroller unless the view sits in a taller one. */
  scroller?: HTMLElement;
  /** Called after each animated move, so a synchronized pane can follow in the same frame. */
  step?: () => void;
  /** False jumps at once (reduced motion). */
  smooth?: boolean;
}

/**
 * The animated counterpart of `EditorView.scrollIntoView(pos, { y: "center" })`: scrolls `pos`
 * to the middle of its scroller over {@link navigationScrollDuration}. Returns a function that
 * stops it.
 *
 * Animate to a document position only through this. A pixel target worked out once is wrong
 * for a far position: CodeMirror knows the heights of the lines it has drawn and estimates the
 * rest, so wrapped lines and alignment spacers on the way move the position after the scroll
 * starts. This aims at the position again from the latest heights on every frame and ends with
 * CodeMirror's own `scrollIntoView`, which draws and measures the target before it scrolls.
 */
export function smoothScrollIntoView(view: EditorView, pos: number, options: SmoothScrollOptions = {}): () => void {
  const { scroller = view.scrollDOM, step = () => {}, smooth = true } = options;
  let frame = -1;
  let stopped = false;
  // The view's own overview lanes and scrollbar sit outside a pane's scroller.
  const inputs = [scroller, view.dom];
  const stop = () => {
    stopped = true;
    cancelAnimationFrame(frame);
    for (const el of inputs) for (const type of USER_SCROLLS) el.removeEventListener(type, stop);
  };
  const { doc, selection } = view.state;
  const settle = () => {
    if (stopped) return;
    view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    step();
    // Its scroll is applied in this frame's measure, which runs before this callback.
    frame = requestAnimationFrame(() => rest(undefined, scroller.scrollTop, 0));
  };
  // Lines drawn after the jump can still move the position: the other pane of an aligned diff
  // draws its lines only once it has followed, resizing the spacers above it. Aim again whenever
  // it moves, until it has rested a few frames or the user has scrolled or moved the selection.
  // `top` is undefined in the first frame after an aim, which takes it as it finds it.
  const rest = (top: number | undefined, scrollTop: number, quiet: number) => {
    if (stopped) return;
    // A changed document may no longer hold `pos`.
    if (view.state.doc !== doc || view.state.selection !== selection) return stop();
    const caret = view.coordsAtPos(pos);
    if (!caret) return stop();
    const now = caret.top - view.documentTop;
    if (top === undefined) {
      // Measuring a wrapped line can adjust scrollTop and leave the drawn caret off center.
      const middle = scroller.getBoundingClientRect().top + scroller.clientHeight / 2;
      const offset = (caret.top + caret.bottom) / 2 - middle;
      if (Math.abs(offset) > 1) {
        scroller.scrollTop += offset;
        step();
      }
      top = now;
      scrollTop = scroller.scrollTop;
    }
    if (Math.abs(now - top) > 0.5) return settle();
    if (scroller.scrollTop !== scrollTop || quiet >= RESTING_FRAMES) return stop();
    frame = requestAnimationFrame(() => rest(top, scrollTop, quiet + 1));
  };
  for (const el of inputs) for (const type of USER_SCROLLS) el.addEventListener(type, stop, { passive: true });
  if (!smooth) {
    settle();
    return stop;
  }
  view.requestMeasure({
    read: () => ({
      from: scroller.scrollTop,
      // The document's offset in the scroller does not change while it scrolls.
      offset: view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop,
      half: scroller.clientHeight / 2,
    }),
    write: ({ from, offset, half }) => {
      if (stopped) return;
      const lineHeight = view.defaultLineHeight;
      const target = () => offset + view.lineBlockAt(pos).top + lineHeight / 2 - half;
      const duration = navigationScrollDuration(Math.abs(target() - from), lineHeight);
      // A measure's write phase is inside an update, where the view cannot dispatch.
      if (!duration) return queueMicrotask(settle);
      const start = performance.now();
      frame = requestAnimationFrame(function tick(now) {
        if (stopped) return;
        const t = Math.min(1, Math.max(0, now - start) / duration);
        scroller.scrollTop = from + (target() - from) * (1 - (1 - t) ** 3);
        step();
        if (t < 1) frame = requestAnimationFrame(tick);
        else settle();
      });
    },
  });
  return stop;
}
