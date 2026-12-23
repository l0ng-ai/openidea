import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/** `margin` widened by `offset`; at most what leaves a line in the middle of `visible` pixels. */
export function scrollOffsetMargin(margin: number, offset: number, lineHeight: number, visible: number): number {
  return Math.max(margin, Math.min(margin + offset, (visible - lineHeight) / 2));
}

/** Knows whether the scroll CodeMirror is about to do follows the caret. */
class CaretScroll {
  due = false;

  update(u: ViewUpdate) {
    // Vim's keys report "scroll": `Ctrl-E`, `H` and `L` place the caret at the very edge.
    for (const tr of u.transactions) if (tr.scrollIntoView) this.due = !tr.isUserEvent("scroll");
  }
}

/**
 * "Vertical scroll offset": lines kept visible above and below the caret when a command or typing
 * scrolls it into view. A scroll to a chosen place (`EditorView.scrollIntoView`) keeps its own
 * margins. Not `EditorView.scrollMargins`: CodeMirror also hides tooltips in those.
 */
export function verticalScrollOffset(lines: number): Extension {
  const plugin: ViewPlugin<CaretScroll> = ViewPlugin.fromClass(CaretScroll, {
    provide: () =>
      EditorView.scrollHandler.of((view, range, options) => {
        const value = view.plugin(plugin);
        if (!value?.due) return false;
        value.due = false;
        const { clientHeight, scrollHeight } = view.scrollDOM;
        // An editor as high as its text scrolls with what it sits in.
        if (options.y !== "nearest" || scrollHeight <= clientHeight) return false;
        if (range.head !== view.state.selection.main.head) return false;
        const covered = view.state.facet(EditorView.scrollMargins).map((margin) => margin(view));
        const edge = (side: "top" | "bottom") => Math.max(0, ...covered.map((m) => m?.[side] ?? 0));
        const lineHeight = view.defaultLineHeight;
        // CodeMirror goes on to scroll with these options.
        options.yMargin = scrollOffsetMargin(
          options.yMargin,
          lines * lineHeight,
          lineHeight,
          clientHeight - edge("top") - edge("bottom"),
        );
        return false;
      }),
  });
  return plugin;
}
