import type { SelectionRange } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { LineMotion } from "./caretDrag";

interface CaretRect {
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
  fromX?: number;
  fromY?: number;
}

interface SelectionPoint {
  x: number;
  y: number;
}

/** Read in CodeMirror's measure phase. The frame covers the scroller, excluding its scrollbars. */
export function measureCarets(view: EditorView, dragging = false, line?: LineMotion, previous?: SelectionRange) {
  const { scrollDOM: scroll, scaleX, scaleY } = view;
  const editor = view.dom.getBoundingClientRect();
  const box = scroll.getBoundingClientRect();
  const { clientWidth: width, clientHeight: height, scrollLeft, scrollTop } = scroll;
  const left = (box.left - editor.left) / scaleX + scroll.clientLeft - view.dom.clientLeft;
  const top = (box.top - editor.top) / scaleY + scroll.clientTop - view.dom.clientTop;
  const carets: CaretRect[] = [];
  const focused = view.hasFocus;
  const composing = view.compositionStarted;
  const snapshot = { width, height, scrollLeft, scrollTop, focused, composing, dragging, carets };
  const clientX = box.left + scroll.clientLeft * scaleX;
  const clientY = box.top + scroll.clientTop * scaleY;
  const result = {
    left,
    top,
    snapshot,
    retry: false,
    clientX,
    clientY,
    scaleX,
    scaleY,
    selectionPoint: undefined as SelectionPoint | undefined,
  };
  const { ranges, main } = view.state.selection;
  if (!focused || composing || !width || !height || scroll.classList.contains("cm-vimMode")) {
    return result;
  }
  const visible = (pos: number) => view.visibleRanges.some(({ from, to }) => from <= pos && pos <= to);
  if (!dragging && !line && ranges.some((r) => !r.empty)) {
    // A settled selection has no native cursor marker. Keep its moving end
    // in host coordinates for a click into another pane, outside the snapshot.
    const head = visible(main.head) && view.coordsAtPos(main.head, main.assoc || 1);
    if (head && head.bottom > head.top) {
      result.selectionPoint = {
        x: Math.max(clientX, Math.min(clientX + width * scaleX, head.left)),
        y: Math.max(clientY, Math.min(clientY + height * scaleY, (head.top + head.bottom) / 2)),
      };
    }
    return result;
  }

  // Use the native marker for its shape (including block carets), but measure the
  // destination from the document: a glide transition can still be in flight.
  const marker = scroll.querySelector<HTMLElement>(":scope > .cm-cursorLayer > .cm-cursor");
  const stroke = marker ? marker.getBoundingClientRect().width / scaleX : 0;
  if (!marker || stroke <= 0) {
    result.retry = visible(main.head);
    return result;
  }
  const margin = parseFloat(getComputedStyle(marker).marginLeft) || 0;
  const { from, to } = view.viewport;
  // A gutter drag starts at the fixed boundary. A click collapsing a
  // selection starts at the moving end of the old range, in either direction.
  const start = line === "start" && !main.empty ? main.anchor : previous?.head;
  for (const range of ranges) {
    if (range.head < from || range.head > to) continue;
    const pos = view.coordsAtPos(range.head, range.assoc || 1);
    if (!pos || pos.bottom <= pos.top) {
      // Never suppress the whole native layer if a visible caret could be missing.
      if (visible(range.head)) {
        carets.length = 0;
        result.retry = true;
        break;
      }
      continue;
    }
    const x = (pos.left - clientX) / scaleX + margin;
    const y = (pos.top - clientY) / scaleY;
    const h = (pos.bottom - pos.top) / scaleY;
    if (x + stroke <= 0 || x >= width || y + h <= 0 || y >= height) continue;
    const rect: CaretRect = { x, y, width: stroke, height: h, primary: range === main };
    if (rect.primary && start !== undefined && visible(start)) {
      const source = view.coordsAtPos(start, previous?.assoc || 1);
      if (source && source.bottom > source.top) {
        const fromX = (source.left - clientX) / scaleX + margin;
        const fromY = (source.top - clientY) / scaleY;
        if (fromX + stroke > 0 && fromX < width && fromY < height && source.bottom > clientY) {
          rect.fromX = fromX;
          rect.fromY = fromY;
        }
      }
    }
    carets.push(rect);
  }
  return result;
}

export type CaretSnapshot = ReturnType<typeof measureCarets>["snapshot"];

/** A second layout pass for the same target must not invalidate an in-flight paint reply. */
export function sameCaretSnapshot(a: CaretSnapshot, b: CaretSnapshot): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.scrollLeft === b.scrollLeft &&
    a.scrollTop === b.scrollTop &&
    a.focused === b.focused &&
    a.composing === b.composing &&
    a.dragging === b.dragging &&
    a.carets.length === b.carets.length &&
    a.carets.every((rect, i) => {
      const next = b.carets[i]!;
      return (
        rect.x === next.x &&
        rect.y === next.y &&
        rect.width === next.width &&
        rect.height === next.height &&
        rect.fromX === next.fromX &&
        rect.fromY === next.fromY &&
        rect.primary === next.primary
      );
    })
  );
}
