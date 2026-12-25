import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/**
 * Line-end hints (inline blame, line-end lenses, plugin messages) draw from a zero-width anchor,
 * so they widen the scroller without widening the content, and most of them leave on an edit and
 * come back a moment later. While they are away the scroll range shrinks and the browser pulls a
 * horizontally scrolled view back to the left: the text jumps sideways as the user types.
 * A 1px spacer at the visible right edge keeps the range from shrinking under the view; it moves
 * with the view and never adds scroll room of its own. An edit that isn't typing (Reformat Code
 * splitting one long line) can leave no text at all in view: the range shrinks then.
 */
export const horizontalScrollHold = [
  ViewPlugin.fromClass(
    class {
      readonly spacer: HTMLElement;
      private lastX = -1;
      private readonly onScroll = () => this.place();

      constructor(readonly view: EditorView) {
        this.spacer = document.createElement("div");
        this.spacer.className = "cm-openidea-scrollHold";
        this.spacer.setAttribute("aria-hidden", "true");
        view.scrollDOM.appendChild(this.spacer);
        view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
        this.place();
      }

      update(u: ViewUpdate) {
        const rewritten =
          u.docChanged && !u.transactions.some((tr) => tr.isUserEvent("input.type") || tr.isUserEvent("delete"));
        if (rewritten && this.lastX > 0) {
          this.view.requestMeasure({
            read: () => {
              this.spacer.style.display = "none";
              const { scrollLeft, scrollWidth } = this.view.scrollDOM;
              this.spacer.style.display = "";
              return { scrollLeft, scrollWidth };
            },
            write: ({ scrollLeft, scrollWidth }) => this.put(scrollWidth <= scrollLeft ? 0 : this.edge()),
          });
        } else if (u.geometryChanged) this.view.requestMeasure({ read: () => this.edge(), write: (x) => this.put(x) });
      }

      private edge(): number {
        const { scrollLeft, clientWidth, scrollWidth } = this.view.scrollDOM;
        if (scrollLeft <= 0 || scrollWidth <= clientWidth) return 0;
        // Clamp to the current scrollWidth so elastic overscroll or fractional scrollLeft
        // cannot push the 1px spacer past the end and grow the scroll range (#7270).
        return Math.max(0, Math.min(Math.ceil(scrollLeft + clientWidth), scrollWidth) - 1);
      }

      private put(x: number) {
        if (x === this.lastX) return;
        this.lastX = x;
        this.spacer.style.left = `${x}px`;
      }

      private place() {
        this.put(this.edge());
      }

      destroy() {
        this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
        this.spacer.remove();
      }
    },
  ),
  EditorView.baseTheme({
    ".cm-openidea-scrollHold": {
      position: "absolute",
      top: "0",
      width: "1px",
      height: "1px",
      pointerEvents: "none",
      visibility: "hidden",
    },
  }),
];
