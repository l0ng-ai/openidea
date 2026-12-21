import { useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, type RefObject } from "react";
import { defaultRangeExtractor, type Range } from "@tanstack/react-virtual";
import { rowElement } from "./consoleCaret";
import { PopupDocument } from "./popupDocument";

/**
 * The selected rows. A mouse selection keeps every row between its ends mounted, so the
 * browser's selection (and copying it) holds the text between them. A caret (a collapsed
 * selection) and a keyboard selection keep only their ends: ⇧⌃Home over a long output would
 * otherwise mount every line, and the console copies a keyboard selection from its model.
 */
type SelectedRows = {
  start: number;
  end: number;
  dragging: boolean;
  ends: boolean;
  collapsed: boolean;
  /** The panel's stay in one document these rows come from: a detached tool window has its own selection. */
  mount: object;
};

/** The text position at a point, in WebKit and Chromium (`caretRangeFromPoint`) or Firefox. */
function caretAt(doc: Document, x: number, y: number): { node: Node; offset: number } | null {
  const range = doc.caretRangeFromPoint?.(x, y);
  if (range) return { node: range.startContainer, offset: range.startOffset };
  const position = (
    doc as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }
  ).caretPositionFromPoint?.(x, y);
  return position ? { node: position.offsetNode, offset: position.offset } : null;
}

/** Keep the browser's selection endpoints, and the text between them, mounted. */
export function useConsoleSelection(host: RefObject<HTMLDivElement | null>, pauseFollow: () => void) {
  const pause = useEffectEvent(pauseFollow);
  const [selected, setSelected] = useState<SelectedRows | null>(null);
  /** The panel's stay in one document whose current selection the keyboard (the caret) made, not the mouse. */
  const keyboard = useRef<object | null>(null);
  // A detached tool window moves the mounted console into its own document.
  const doc = useContext(PopupDocument) ?? document;
  // A new token each time the panel moves (detaching and docking again), so state from an earlier stay never matches.
  const mount = useMemo(() => ({ doc }), [doc]);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let dragging = false;
    let pointer: { x: number; y: number } | null = null;
    const indexOf = (node: Node | null) => {
      const row = rowElement(el, node);
      return row ? Number(row.dataset.index) : null;
    };
    const update = () => {
      const selection = doc.getSelection();
      const anchor = indexOf(selection?.anchorNode ?? null);
      const focus = indexOf(selection?.focusNode ?? null);
      const next: SelectedRows | null =
        selection && anchor !== null && focus !== null
          ? {
              start: Math.min(anchor, focus),
              end: Math.max(anchor, focus),
              dragging,
              ends: keyboard.current === mount && !dragging,
              collapsed: selection.isCollapsed && !dragging,
              mount,
            }
          : null;
      setSelected((prev) =>
        prev?.start === next?.start &&
        prev?.end === next?.end &&
        prev?.dragging === next?.dragging &&
        prev?.ends === next?.ends &&
        prev?.collapsed === next?.collapsed &&
        prev?.mount === next?.mount
          ? prev
          : next,
      );
      if (next && !selection!.isCollapsed) pause();
    };
    const down = (event: MouseEvent) => {
      if (event.button !== 0) return;
      keyboard.current = null;
      const index = indexOf(event.target as Node);
      if (index === null) return;
      dragging = true;
      // Shift+click extends the selection from its anchor, which may be far off screen: keep its
      // row and every row up to the click mounted, or the browser's selection loses its start.
      const anchor = event.shiftKey ? indexOf(doc.getSelection()?.anchorNode ?? null) : null;
      const start = anchor === null ? index : Math.min(anchor, index);
      const end = anchor === null ? index : Math.max(anchor, index);
      // Pin the anchor before a scroll can recycle it, even before selectionchange fires.
      setSelected({ start, end, dragging: true, ends: false, collapsed: false, mount });
      pause();
    };
    const up = () => {
      dragging = false;
      pointer = null;
      update();
    };
    // Dragging past the top or bottom edge auto-scrolls the console, but the browser leaves the
    // selection's focus on the last row it hit inside: the selection stopped one panel from where
    // it began. Extend it to the row at that edge as the console scrolls.
    const followPointer = () => {
      if (!dragging || !pointer) return;
      const rect = el.getBoundingClientRect();
      if (pointer.y >= rect.top && pointer.y < rect.bottom) return;
      const y = pointer.y < rect.top ? rect.top + 2 : rect.bottom - 2;
      const x = Math.min(Math.max(pointer.x, rect.left + 2), rect.right - 2);
      const caret = caretAt(doc, x, y);
      const selection = doc.getSelection();
      if (!caret || !selection?.rangeCount || !rowElement(el, caret.node)) return;
      selection.extend(caret.node, caret.offset);
    };
    const move = (event: MouseEvent) => {
      if (!dragging) return;
      pointer = { x: event.clientX, y: event.clientY };
      followPointer();
    };
    el.addEventListener("mousedown", down);
    el.addEventListener("scroll", followPointer);
    doc.addEventListener("mousemove", move);
    doc.addEventListener("mouseup", up);
    doc.addEventListener("selectionchange", update);
    return () => {
      el.removeEventListener("mousedown", down);
      el.removeEventListener("scroll", followPointer);
      doc.removeEventListener("mousemove", move);
      doc.removeEventListener("mouseup", up);
      doc.removeEventListener("selectionchange", update);
    };
  }, [host, doc, mount]);

  const rangeExtractor = useCallback(
    (range: Range) => {
      const visible = defaultRangeExtractor(range);
      if (!selected || selected.mount !== mount || !visible.length) return visible;
      const indices = new Set(visible);
      if (selected.collapsed || selected.ends) {
        for (const i of [selected.start, selected.end]) if (i < range.count) indices.add(i);
        return [...indices].sort((a, b) => a - b);
      }
      // During a drag, scrolling must also render every line up to the pointer.
      const start = Math.max(0, selected.dragging ? Math.min(selected.start, visible[0]!) : selected.start);
      const end = Math.min(
        range.count - 1,
        selected.dragging ? Math.max(selected.end, visible[visible.length - 1]!) : selected.end,
      );
      for (let i = start; i <= end; i++) indices.add(i);
      return [...indices].sort((a, b) => a - b);
    },
    [selected, mount],
  );
  /** A jump can recycle the anchor before the browser dispatches selectionchange. */
  const markKeyboardSelection = useCallback(
    (jump?: { anchor: number; focus: number }) => {
      keyboard.current = mount;
      if (jump)
        setSelected({
          start: Math.min(jump.anchor, jump.focus),
          end: Math.max(jump.anchor, jump.focus),
          dragging: false,
          ends: true,
          collapsed: false,
          mount,
        });
    },
    [mount],
  );
  /** Whether the live selection was made with the keyboard. */
  const keyboardSelection = useCallback(() => keyboard.current === mount, [mount]);
  return {
    rangeExtractor,
    selecting: selected !== null && selected.mount === mount && !selected.collapsed,
    markKeyboardSelection,
    keyboardSelection,
    /** The panel's current stay in one document; state read from the selection is valid only for it. */
    mount,
  };
}
