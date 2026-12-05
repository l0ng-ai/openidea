/**
 * WebKitGTK (DMA-BUF renderer, seen on KDE Wayland) can leave the last frame of a scroll on
 * screen, so the editor's text stays blurry until something repaints it (#7881). On Linux the
 * text is repainted once scrolling has settled: a one-frame opacity change makes WebKit draw it
 * again, at its resting position.
 */
import { type EditorView, ViewPlugin } from "@codemirror/view";
import { guessOs } from "@/platform/platformInfo";

/** Quiet time after the last scroll event before repainting. */
const SETTLED_MS = 150;
/** Long enough for WebKit to draw a frame with the change. */
const RESTORE_MS = 50;

export function scrollRepaint(linux = guessOs() === "linux") {
  if (!linux) return [];
  return ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | undefined;
      constructor(readonly view: EditorView) {
        view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
      }
      onScroll = () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(this.repaint, SETTLED_MS);
      };
      repaint = () => {
        this.view.contentDOM.style.opacity = "0.999";
        this.timer = setTimeout(this.restore, RESTORE_MS);
      };
      restore = () => this.view.contentDOM.style.removeProperty("opacity");
      destroy() {
        clearTimeout(this.timer);
        this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
        this.view.contentDOM.style.removeProperty("opacity");
      }
    },
  );
}
