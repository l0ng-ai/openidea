import { ViewPlugin, type EditorView } from "@codemirror/view";
import { usePlatform } from "@/platform/platformInfo";

/**
 * WebKitGTK before 2.54 can leave the asynchronously scrolled layer between pixels even
 * though scrollTop reports a whole pixel (#7881). Reposition it once the native gesture
 * ends. 2.54 replaced the compositor, and the extra repaint there shows as a flicker.
 */

/**
 * `scrollend` can arrive while the compositor is still ahead of the offset the page reads
 * (between wheel notches, or as a kinetic scroll continues). Writing that offset back snaps
 * the view to where it was (#10764), so the realign waits until scrolling has been quiet.
 */
const SETTLE_MS = 150;
function needsRealign(): boolean {
  const version = usePlatform.getState().webkitVersion;
  // Unknown (an older backend, or the browser build): keep the workaround.
  if (!version) return true;
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major < 2 || (major === 2 && minor < 54);
}

export const alignScrollOnWayland = ViewPlugin.fromClass(
  class {
    private top: number;
    private moved = false;
    private settle: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly view: EditorView) {
      const scroller = view.scrollDOM;
      this.top = scroller.scrollTop;
      if (!("onscrollend" in scroller)) return;
      scroller.addEventListener("scroll", this.onScroll, { passive: true });
      scroller.addEventListener("wheel", this.cancel, { passive: true });
      scroller.addEventListener("scrollend", this.onScrollEnd);
    }

    private onScroll = () => {
      const top = this.view.scrollDOM.scrollTop;
      if (top === this.top) return;
      this.top = top;
      this.moved = true;
      this.cancel();
    };

    private cancel = () => {
      clearTimeout(this.settle);
      this.settle = undefined;
    };

    private onScrollEnd = () => {
      if (!this.moved) return;
      this.moved = false;
      if (!usePlatform.getState().wayland || !needsRealign()) return;
      this.cancel();
      this.settle = setTimeout(this.realign, SETTLE_MS);
    };

    private realign = () => {
      this.settle = undefined;
      const scroller = this.view.scrollDOM;
      const top = scroller.scrollTop;
      // An offset no scroll event reported is not where the view is yet.
      if (top !== this.top) return;
      // WebKit ignores a write of its current offset. Move away and back in the same frame.
      scroller.scrollTop = top > 0 ? top - 1 : top + 1;
      scroller.scrollTop = top;
    };

    destroy() {
      const scroller = this.view.scrollDOM;
      this.cancel();
      scroller.removeEventListener("scroll", this.onScroll);
      scroller.removeEventListener("wheel", this.cancel);
      scroller.removeEventListener("scrollend", this.onScrollEnd);
    }
  },
);
