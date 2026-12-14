import { ViewPlugin, type EditorView } from "@codemirror/view";
import { usePlatform } from "@/platform/platformInfo";

/**
 * WebKitGTK can leave the asynchronously scrolled layer between pixels even though
 * scrollTop reports a whole pixel (#7881). Reposition it once the native gesture ends.
 */
export const alignScrollOnWayland = ViewPlugin.fromClass(
  class {
    private top: number;
    private moved = false;

    constructor(private readonly view: EditorView) {
      const scroller = view.scrollDOM;
      this.top = scroller.scrollTop;
      if (!("onscrollend" in scroller)) return;
      scroller.addEventListener("scroll", this.onScroll, { passive: true });
      scroller.addEventListener("scrollend", this.onScrollEnd);
    }

    private onScroll = () => {
      const top = this.view.scrollDOM.scrollTop;
      if (top === this.top) return;
      this.top = top;
      this.moved = true;
    };

    private onScrollEnd = () => {
      if (!this.moved) return;
      this.moved = false;
      if (!usePlatform.getState().wayland) return;
      const scroller = this.view.scrollDOM;
      const top = scroller.scrollTop;
      // WebKit ignores a write of its current offset. Move away and back in the same frame.
      this.top = top;
      scroller.scrollTop = top > 0 ? top - 1 : top + 1;
      scroller.scrollTop = top;
    };

    destroy() {
      const scroller = this.view.scrollDOM;
      scroller.removeEventListener("scroll", this.onScroll);
      scroller.removeEventListener("scrollend", this.onScrollEnd);
    }
  },
);
