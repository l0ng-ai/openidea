import type { SelectionRange } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { measureCarets } from "./caretGeometry";

type Point = { x: number; y: number };
type Origin = Point | SelectionRange;

/** Shared only by editors with the same active contribution. No layout reads during a click. */
export class CaretOrigins {
  private readonly points = new WeakMap<Element, Point>();

  watch(view: EditorView, schedule?: () => void) {
    const content = view.contentDOM;
    let entry: Point | undefined;
    let click: Point | undefined;
    let pressed: Origin | undefined;
    let origin: Origin | undefined;
    // A pane can receive focus between pointerdown and CodeMirror's mousedown.
    const beforeFocus = (event: PointerEvent) => {
      const source = view.root.activeElement;
      entry = event.button === 0 && source && source !== content ? this.points.get(source) : undefined;
    };
    const resetGesture = () => {
      entry = undefined;
      click = undefined;
      pressed = undefined;
      origin = undefined;
    };
    const capture = (event: MouseEvent) => {
      const source = view.root.activeElement;
      const from = entry;
      resetGesture();
      if (event.button !== 0) {
        return;
      }
      click = { x: event.clientX, y: event.clientY };
      pressed = from ?? (source && source !== content ? this.points.get(source) : undefined);
      if (!pressed && source === content && view.state.selection.ranges.some((range) => !range.empty)) {
        // A settled selection has no drawn caret. Resolve its head in the
        // same measure pass as the click, even if release never painted.
        pressed = view.state.selection.main;
      }
    };
    const clear = () => {
      resetGesture();
      this.points.delete(content);
    };
    const select = (pointer: boolean) => {
      if (!view.state.selection.main.empty) {
        // Until the selection head is measured a rapid switch can still use
        // the press or the last confirmed position in this pane.
        if (pointer && click) {
          this.points.set(content, click);
        }
        resetGesture();
        return;
      }
      if (!pointer) {
        clear();
        return;
      }
      // A fast A -> B -> A can leave B before its first measure. Use the
      // confirmed click until we have the actual centre of B's caret.
      if (click) {
        this.points.set(content, click);
      }
      origin = pressed ?? origin;
      pressed = undefined;
      click = undefined;
    };
    const release = (event: MouseEvent) => {
      // A focus change onto the very same position can skip select.pointer.
      if (event.button === 0 && pressed && "x" in pressed && view.hasFocus && view.state.selection.main.empty) {
        select(true);
        schedule?.();
      }
    };
    content.addEventListener("pointerdown", beforeFocus, true);
    content.addEventListener("mousedown", capture, true);
    content.addEventListener("mouseup", release, true);
    content.addEventListener("pointercancel", clear);
    content.addEventListener("blur", clear);

    return {
      get previousSelection() {
        const { main, ranges } = view.state.selection;
        return origin && "head" in origin && main.empty && ranges.length === 1 ? origin : undefined;
      },
      select,
      clear,
      update: ({
        snapshot,
        clientX,
        clientY,
        scaleX,
        scaleY,
        retry,
        selectionPoint,
      }: ReturnType<typeof measureCarets>) => {
        // A temporarily missing native marker is not a completed handoff.
        if (retry) {
          return;
        }
        const start = origin;
        origin = undefined;
        const caret = snapshot.carets.find((r) => r.primary);
        if (selectionPoint) {
          this.points.set(content, selectionPoint);
          return;
        }
        if (!caret) {
          this.points.delete(content);
          return;
        }
        const cx = caret.x + caret.width / 2;
        const cy = caret.y + caret.height / 2;
        this.points.set(content, { x: clientX + cx * scaleX, y: clientY + cy * scaleY });
        if (view.state.selection.main.empty && start && "x" in start) {
          // Give the new frame only the entry point of the line through its own viewport.
          const dx = (start.x - clientX) / scaleX - cx;
          const dy = (start.y - clientY) / scaleY - cy;
          const tx = edgeFraction(caret.x, dx, snapshot.width - caret.width);
          const ty = edgeFraction(caret.y, dy, snapshot.height - caret.height);
          const t = Math.max(0, Math.min(1, tx, ty));
          caret.fromX = caret.x + t * dx;
          caret.fromY = caret.y + t * dy;
        }
      },
      destroy: () => {
        content.removeEventListener("pointerdown", beforeFocus, true);
        content.removeEventListener("mousedown", capture, true);
        content.removeEventListener("mouseup", release, true);
        content.removeEventListener("pointercancel", clear);
        content.removeEventListener("blur", clear);
        clear();
      },
    };
  }
}

function edgeFraction(start: number, delta: number, limit: number) {
  if (delta === 0) {
    return Infinity;
  }
  return (delta < 0 ? -start : limit - start) / delta;
}
