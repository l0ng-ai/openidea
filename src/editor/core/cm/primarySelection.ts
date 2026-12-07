import { EditorSelection } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import { usePlatform } from "@/platform/platformInfo";

/**
 * X11: when another application takes the primary selection, WebKitGTK clears the page's
 * selection. An editor in an inactive window is still the document's active element, so
 * CodeMirror writes its selection back into the page, which claims the primary selection
 * again: no other application could keep a selection while an editor had one. While the
 * window is inactive the editor accepts the cleared selection (its carets stay where they
 * were), as X11 and GTK applications give up theirs.
 */
export function yieldPrimarySelection(view: EditorView, doc: Document = view.contentDOM.ownerDocument): boolean {
  if (doc.hasFocus() || doc.activeElement !== view.contentDOM) return false;
  const { selection } = view.state;
  if (selection.ranges.every((r) => r.empty)) return false;
  const dom = doc.getSelection();
  // The editor's own range is still in the page: nothing was taken from it.
  if (dom && dom.rangeCount > 0 && !dom.isCollapsed && view.contentDOM.contains(dom.anchorNode)) return false;
  view.dispatch({
    selection: EditorSelection.create(
      selection.ranges.map((r) => EditorSelection.cursor(r.head, r.assoc)),
      selection.mainIndex,
    ),
  });
  return true;
}

/** Installs [`yieldPrimarySelection`] on Linux, ahead of CodeMirror's own `selectionchange` handling. */
export const primarySelectionYield = ViewPlugin.fromClass(
  class {
    private readonly doc: Document | null;
    private readonly onSelectionChange = () => void yieldPrimarySelection(this.view);

    constructor(private readonly view: EditorView) {
      this.doc = usePlatform.getState().os === "linux" ? view.contentDOM.ownerDocument : null;
      // Capture runs before CodeMirror's listener on the same document.
      this.doc?.addEventListener("selectionchange", this.onSelectionChange, true);
    }

    destroy() {
      this.doc?.removeEventListener("selectionchange", this.onSelectionChange, true);
    }
  },
);
