import { useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, type RefObject } from "react";
import { defaultRangeExtractor, type Range } from "@tanstack/react-virtual";
import { domFromCaret, rowElement } from "./consoleCaret";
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

type Bounds = {
  clientLeft: number;
  clientTop: number;
  clientRight: number;
  clientBottom: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
};

function clamp(value: number, min: number, max: number): number {
  return min > max ? (min + max) / 2 : Math.min(Math.max(value, min), max);
}

/** Visible client and padded content bounds of `el`, excluding borders and scrollbars. */
function contentBounds(el: HTMLElement): Bounds {
  const rect = el.getBoundingClientRect();
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  const pt = parseFloat(style?.paddingTop ?? "") || 0;
  const pb = parseFloat(style?.paddingBottom ?? "") || 0;
  const pl = parseFloat(style?.paddingLeft ?? "") || 0;
  const pr = parseFloat(style?.paddingRight ?? "") || 0;
  const clientLeft = rect.left + el.clientLeft;
  const clientTop = rect.top + el.clientTop;
  const clientWidth =
    el.clientWidth > 0 && rect.width > 0 ? Math.min(el.clientWidth, rect.width) : el.clientWidth || rect.width;
  const clientHeight =
    el.clientHeight > 0 && rect.height > 0 ? Math.min(el.clientHeight, rect.height) : el.clientHeight || rect.height;
  const clientRight = clientLeft + clientWidth;
  const clientBottom = clientTop + clientHeight;
  const left = Math.min(clientLeft + pl, clientRight);
  const right = Math.max(left, clientRight - pr);
  const top = Math.min(clientTop + pt, clientBottom);
  const bottom = Math.max(top, clientBottom - pb);
  return { clientLeft, clientTop, clientRight, clientBottom, left, right, top, bottom };
}

/** The text position at a point, in WebKit and Chromium (`caretRangeFromPoint`) or Firefox. */
function caretAt(doc: Document, x: number, y: number): { node: Node; offset: number } | null {
  const range = doc.caretRangeFromPoint?.(x, y);
  if (range) return { node: range.startContainer, offset: range.startOffset };
  const position = (
    doc as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }
  ).caretPositionFromPoint?.(x, y);
  return position ? { node: position.offsetNode, offset: position.offset } : null;
}

/** First or last selectable DOM point inside a mounted console row. */
function rowEdgePoint(row: HTMLElement, side: "start" | "end"): { node: Node; offset: number } {
  const point = domFromCaret(row, side === "start" ? 0 : Number.MAX_SAFE_INTEGER);
  if (point.node !== row) return point;
  let direct: Text | null = null;
  for (let child = row.firstChild; child; child = child.nextSibling) {
    if (child.nodeType !== Node.TEXT_NODE) continue;
    const text = child as Text;
    if (!text.length || text.nodeValue === "\n") continue;
    direct = text;
    if (side === "start") break;
  }
  if (direct) return { node: direct, offset: side === "start" ? 0 : direct.length };
  return { node: row, offset: 0 };
}

/** Topmost (`start`) or bottommost (`end`) mounted row intersecting the visible viewport. */
function visibleEdgeRow(el: HTMLElement, bounds: Bounds, side: "start" | "end"): HTMLElement | null {
  const rows = el.querySelectorAll<HTMLElement>("[data-index]");
  let best: HTMLElement | null = null;
  let bestIndex = side === "start" ? Infinity : -Infinity;
  let measured = false;
  for (const row of rows) {
    const r = row.getBoundingClientRect();
    if (r.height > 0) {
      measured = true;
      if (r.bottom <= bounds.clientTop || r.top >= bounds.clientBottom) continue;
    } else if (measured) {
      continue;
    }
    const index = Number(row.dataset.index);
    if (side === "start" ? index < bestIndex : index > bestIndex) {
      bestIndex = index;
      best = row;
    }
  }
  if (!best && rows.length) return side === "start" ? rows[0]! : rows[rows.length - 1]!;
  return best;
}

/** The mounted row closest vertically to `y`. */
function nearestRow(el: HTMLElement, y: number): HTMLElement | null {
  const rows = el.querySelectorAll<HTMLElement>("[data-index]");
  let best: HTMLElement | null = null;
  let bestDist = Infinity;
  for (const row of rows) {
    const r = row.getBoundingClientRect();
    const dist = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    if (dist < bestDist) {
      bestDist = dist;
      best = row;
      if (dist === 0) break;
    }
  }
  return best;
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
    const win = doc.defaultView ?? window;
    let dragging = false;
    let moved = false;
    let clamping = false;
    let downPoint = { x: 0, y: 0 };
    let pointer: { x: number; y: number } | null = null;
    let dragSpan: { start: number; end: number } | null = null;
    let dragAnchorPoint: { node: Node; offset: number } | null = null;
    let autoScrollFrame = 0;
    let autoScrollPrev = 0;
    let autoScrollTarget: number | null = null;
    let lastNativeScrollAt = 0;

    const indexOf = (node: Node | null) => {
      const row = rowElement(el, node);
      return row ? Number(row.dataset.index) : null;
    };
    const setPinned = (next: SelectedRows | null) => {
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
    };
    const stopAutoScroll = () => {
      if (autoScrollFrame) {
        win.cancelAnimationFrame(autoScrollFrame);
        autoScrollFrame = 0;
      }
      autoScrollPrev = 0;
      autoScrollTarget = null;
    };

    // Dragging past the top or bottom edge auto-scrolls the console, but the browser leaves the
    // selection's focus on the last row it hit inside or jumps it to a selectable element outside
    // the console. Extend/clamp it to the visible edge row within the padded client area.
    const extendToEdge = (force: boolean) => {
      if (!dragging || !pointer || !moved) return;
      const bounds = contentBounds(el);
      const above = pointer.y < bounds.top;
      const below = pointer.y >= bounds.bottom;
      if (!above && !below && !force) return;

      const x = clamp(pointer.x, bounds.left + 1, bounds.right - 1);
      let target: { node: Node; offset: number } | null = null;
      if (above) {
        if (el.scrollTop > 0) {
          const caret = caretAt(doc, x, clamp(bounds.top + 1, bounds.top, bounds.bottom));
          if (caret && rowElement(el, caret.node)) target = caret;
        }
        if (!target) {
          const row = visibleEdgeRow(el, bounds, "start");
          if (row) target = rowEdgePoint(row, "start");
        }
      } else if (below) {
        const atBottom =
          el.clientHeight > 0 && el.scrollHeight > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
        if (!atBottom) {
          const caret = caretAt(doc, x, clamp(bounds.bottom - 1, bounds.top, bounds.bottom));
          if (caret && rowElement(el, caret.node)) target = caret;
        }
        if (!target) {
          const row = visibleEdgeRow(el, bounds, "end");
          if (row) target = rowEdgePoint(row, "end");
        }
      } else {
        const y = clamp(pointer.y, bounds.top + 1, bounds.bottom - 1);
        const caret = caretAt(doc, x, y);
        if (caret && rowElement(el, caret.node)) {
          target = caret;
        } else {
          const row = nearestRow(el, y);
          if (row) target = rowEdgePoint(row, pointer.x < bounds.left ? "start" : "end");
        }
      }
      if (!target) return;

      const selection = doc.getSelection();
      if (!selection) return;
      if (doc.activeElement && !el.contains(doc.activeElement)) {
        el.focus({ preventScroll: true });
      }
      const anchorRow = indexOf(selection.anchorNode);
      if (selection.rangeCount && anchorRow !== null) {
        if (selection.focusNode === target.node && selection.focusOffset === target.offset) return;
        clamping = true;
        try {
          if (typeof selection.extend === "function") {
            selection.extend(target.node, target.offset);
          } else {
            selection.setBaseAndExtent(selection.anchorNode!, selection.anchorOffset, target.node, target.offset);
          }
        } finally {
          clamping = false;
        }
        return;
      }
      if (dragAnchorPoint && el.contains(dragAnchorPoint.node)) {
        clamping = true;
        try {
          selection.setBaseAndExtent(dragAnchorPoint.node, dragAnchorPoint.offset, target.node, target.offset);
        } finally {
          clamping = false;
        }
      }
    };

    const tickAutoScroll = (now: number) => {
      autoScrollFrame = 0;
      if (!dragging || !pointer || !moved) return;
      const bounds = contentBounds(el);
      const overflow =
        pointer.y < bounds.top
          ? pointer.y - bounds.top
          : pointer.y >= bounds.bottom
            ? pointer.y - bounds.bottom + 1
            : 0;
      if (!overflow || el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight) {
        stopAutoScroll();
        return;
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if ((overflow < 0 && el.scrollTop <= 0) || (overflow > 0 && el.scrollTop >= maxScroll - 1)) {
        extendToEdge(false);
        stopAutoScroll();
        return;
      }
      // Let native browser autoscroll drive when it is actively scrolling; step in when it stops
      // (e.g. pointer held over an external pane or outside the window).
      if (now - lastNativeScrollAt >= 60) {
        const dt = autoScrollPrev ? Math.min(50, Math.max(1, now - autoScrollPrev)) : 16;
        const speed = Math.min(36, Math.max(4, Math.abs(overflow) * 0.35));
        const next = clamp(el.scrollTop + Math.sign(overflow) * speed * (dt / 16), 0, maxScroll);
        if (next !== el.scrollTop) {
          el.scrollTop = next;
          autoScrollTarget = el.scrollTop;
          extendToEdge(false);
        }
      }
      autoScrollPrev = now;
      autoScrollFrame = win.requestAnimationFrame(tickAutoScroll);
    };

    const startAutoScroll = () => {
      if (autoScrollFrame || el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight) return;
      autoScrollPrev = 0;
      autoScrollFrame = win.requestAnimationFrame(tickAutoScroll);
    };

    const update = () => {
      const selection = doc.getSelection();
      const anchor = indexOf(selection?.anchorNode ?? null);
      const focus = indexOf(selection?.focusNode ?? null);
      if (dragging) {
        if (selection && anchor !== null && selection.anchorNode) {
          dragAnchorPoint = { node: selection.anchorNode, offset: selection.anchorOffset };
        }
        if (selection && anchor !== null && focus !== null) {
          setPinned({
            start: Math.min(anchor, focus),
            end: Math.max(anchor, focus),
            dragging: true,
            ends: false,
            collapsed: false,
            mount,
          });
          if (!selection.isCollapsed) pause();
          return;
        }
        // Keep the drag anchor pinned if WebKit transiently moves focus outside `[data-index]` so
        // virtualization never unmounts it while auto-scrolling, and pull focus back inside.
        setSelected((prev) => {
          if (prev && prev.dragging && prev.mount === mount) return prev;
          if (!dragSpan) return prev;
          return { start: dragSpan.start, end: dragSpan.end, dragging: true, ends: false, collapsed: false, mount };
        });
        if (!clamping && moved && pointer) extendToEdge(true);
        return;
      }
      const next: SelectedRows | null =
        selection && anchor !== null && focus !== null
          ? {
              start: Math.min(anchor, focus),
              end: Math.max(anchor, focus),
              dragging: false,
              ends: keyboard.current === mount,
              collapsed: selection.isCollapsed,
              mount,
            }
          : null;
      setPinned(next);
      if (next && !selection!.isCollapsed) pause();
    };

    const down = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const target = event.target as Node | null;
      let index = indexOf(target);
      if (index === null) {
        const bounds = contentBounds(el);
        if (
          (el.clientWidth > 0 && (event.clientX < bounds.clientLeft || event.clientX >= bounds.clientRight)) ||
          (el.clientHeight > 0 && (event.clientY < bounds.clientTop || event.clientY >= bounds.clientBottom))
        ) {
          return;
        }
        const targetEl = target?.nodeType === Node.ELEMENT_NODE ? (target as Element) : target?.parentElement;
        if (targetEl?.closest("button, input, textarea, [contenteditable]")) return;
        const near = nearestRow(el, event.clientY);
        if (!near) return;
        index = Number(near.dataset.index);
      }
      keyboard.current = null;
      dragging = true;
      moved = false;
      downPoint = { x: event.clientX, y: event.clientY };
      pointer = downPoint;
      // Shift+click extends the selection from its anchor, which may be far off screen: keep its
      // row and every row up to the click mounted, or the browser's selection loses its start.
      const selection = doc.getSelection();
      const anchor = event.shiftKey ? indexOf(selection?.anchorNode ?? null) : null;
      const start = anchor === null ? index : Math.min(anchor, index);
      const end = anchor === null ? index : Math.max(anchor, index);
      dragSpan = { start, end };
      if (event.shiftKey && anchor !== null && selection?.anchorNode) {
        dragAnchorPoint = { node: selection.anchorNode, offset: selection.anchorOffset };
      } else {
        const caret = caretAt(doc, event.clientX, event.clientY);
        if (caret && rowElement(el, caret.node)) {
          dragAnchorPoint = caret;
        } else {
          const row = el.querySelector<HTMLElement>(`[data-index="${index}"]`);
          dragAnchorPoint = row ? rowEdgePoint(row, "start") : null;
        }
      }
      // Pin the anchor before a scroll can recycle it, even before selectionchange fires.
      setPinned({ start, end, dragging: true, ends: false, collapsed: false, mount });
      pause();
    };

    const up = () => {
      if (!dragging) return;
      stopAutoScroll();
      if (moved && pointer) {
        const selection = doc.getSelection();
        const bounds = contentBounds(el);
        const escaped =
          indexOf(selection?.anchorNode ?? null) === null || indexOf(selection?.focusNode ?? null) === null;
        if (escaped || pointer.y < bounds.top || pointer.y >= bounds.bottom) {
          extendToEdge(true);
        }
        const live = doc.getSelection();
        if (
          live &&
          !live.isCollapsed &&
          indexOf(live.anchorNode) !== null &&
          indexOf(live.focusNode) !== null &&
          doc.activeElement &&
          !el.contains(doc.activeElement)
        ) {
          el.focus({ preventScroll: true });
        }
      }
      dragging = false;
      moved = false;
      pointer = null;
      dragSpan = null;
      dragAnchorPoint = null;
      update();
    };

    const onScroll = () => {
      if (autoScrollTarget !== null && Math.abs(el.scrollTop - autoScrollTarget) <= 1) {
        autoScrollTarget = null;
      } else {
        lastNativeScrollAt = performance.now();
      }
      extendToEdge(false);
    };

    const move = (event: MouseEvent) => {
      if (!dragging) return;
      pointer = { x: event.clientX, y: event.clientY };
      if (!moved && (pointer.x !== downPoint.x || pointer.y !== downPoint.y)) moved = true;
      const bounds = contentBounds(el);
      const outside =
        pointer.y < bounds.top ||
        pointer.y >= bounds.bottom ||
        pointer.x < bounds.left ||
        pointer.x >= bounds.right ||
        !el.contains(event.target as Node | null);
      if (outside) event.preventDefault();
      if (moved) {
        extendToEdge(outside);
        if (pointer.y < bounds.top || pointer.y >= bounds.bottom) startAutoScroll();
        else stopAutoScroll();
      }
    };

    el.addEventListener("mousedown", down);
    el.addEventListener("scroll", onScroll);
    doc.addEventListener("mousemove", move, true);
    doc.addEventListener("mouseup", up, true);
    doc.addEventListener("dragend", up, true);
    doc.addEventListener("selectionchange", update);
    win.addEventListener("blur", up);
    return () => {
      stopAutoScroll();
      el.removeEventListener("mousedown", down);
      el.removeEventListener("scroll", onScroll);
      doc.removeEventListener("mousemove", move, true);
      doc.removeEventListener("mouseup", up, true);
      doc.removeEventListener("dragend", up, true);
      doc.removeEventListener("selectionchange", update);
      win.removeEventListener("blur", up);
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
