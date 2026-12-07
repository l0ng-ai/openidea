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
  const settle = () => {
    if (stopped) return;
    view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    step();
  };
  if (!smooth) {
    settle();
    return () => (stopped = true);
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
  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
  };
}
