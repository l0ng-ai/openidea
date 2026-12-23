import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { lockScrollbarCursor } from "./dragCursor";
import styles from "./Scrollbar.module.css";

const MIN_THUMB = 32;
const HORIZONTAL_HIDE_DELAY = 1000;
/** How close to the bottom edge the pointer reveals the horizontal overlay (its height and a little). */
const HORIZONTAL_HOVER_EDGE = 14;

/** Class for the scroller: hides its native vertical scrollbar, which `Scrollbar` replaces. */
export const hideNativeScrollbar = styles.hideNative;
/** Hides the horizontal scrollbar when the tree provides an overlay. */
export const hideNativeHorizontalScrollbar = styles.hideNativeHorizontal;

/**
 * A scrollbar drawn in the DOM over `target` (place both in a
 * `position: relative` box). Dragging it updates the scroll offset before paint,
 * so content rendered on scroll (virtual lists) lands in the same frame. The
 * native one scrolls asynchronously in WebKit and shows blank rows until the
 * page catches up.
 *
 * Pass the scrollable content size to remeasure when content grows; content that grows without it is
 * caught by observing the scroller's children. The vertical
 * scrollbar sets `data-scrollbar-shown` when needed. The horizontal overlay appears
 * on scroll or with the pointer at the bottom edge, and fades when idle.
 */
export function Scrollbar({
  target,
  contentHeight,
  contentWidth,
  horizontal = false,
}: {
  target: RefObject<HTMLElement | null>;
  contentHeight?: number;
  contentWidth?: number;
  horizontal?: boolean;
}) {
  const track = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    pointerId: number;
    point: number;
    offset: number;
    latest: number;
    frame: number;
    unlock: () => void;
  } | null>(null);
  const hideTimer = useRef<number>(0);
  const scheduleHide = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      const el = track.current;
      if (!drag.current && !el?.matches(":hover")) el?.removeAttribute("data-active");
    }, HORIZONTAL_HIDE_DELAY);
  }, []);
  const scroll = (el: HTMLElement, offset: number) => {
    if (horizontal) scrollNow(el, el.scrollTop, offset);
    else scrollNow(el, offset);
  };
  const geometry = useRef<Geometry | null>(null);
  const scrollDrag = () => {
    const current = drag.current;
    if (!current) return;
    current.frame = 0;
    const el = target.current;
    const g = geometry.current;
    if (el && g) scroll(el, current.offset + ((current.latest - current.point) / g.range) * g.max);
  };
  const endDrag = useCallback(() => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    cancelAnimationFrame(current.frame);
    current.unlock();
    delete thumb.current?.dataset.dragging;
    const el = track.current;
    if (el?.hasPointerCapture(current.pointerId)) el.releasePointerCapture(current.pointerId);
    if (horizontal) scheduleHide();
  }, [horizontal, scheduleHide]);

  useLayoutEffect(() => {
    geometry.current = layout(target.current, track.current, thumb.current, horizontal);
  }, [target, contentHeight, contentWidth, horizontal]);
  useEffect(() => {
    const el = target.current;
    if (!el) return;
    const scrollOffset = () => (horizontal ? el.scrollLeft : el.scrollTop);
    let lastOffset: number | null = null;
    let frame = 0;
    const sync = () => {
      geometry.current = layout(el, track.current, thumb.current, horizontal);
    };
    const flush = () => {
      frame = 0;
      const offset = scrollOffset();
      const moved = offset !== (lastOffset ?? 0);
      lastOffset = offset;
      const g = geometry.current;
      // On a scroll only the thumb's position changes: writing the track styles again would
      // invalidate the layout on each scroll event. The observers miss content that grows without
      // resizing a child of the scroller, so compare the size; reading the offset already laid out.
      // The first offset is read here, not in the mount effect, so mounting does not force a layout.
      if (g && thumb.current && (drag.current || sameSize(el, g, horizontal))) {
        if (moved || drag.current) positionThumb(thumb.current, g, offset, horizontal);
      } else {
        sync();
      }
      if (horizontal && moved && geometry.current) {
        track.current?.setAttribute("data-active", "");
        scheduleHide();
      }
    };
    // A same-frame scrollLeft revert (the Project tree's drag guard against WebKit
    // autoscroll) must not move the thumb or flash the overlay. Thumb drags stay
    // synchronous so the thumb still tracks the pointer in the same frame.
    const onScroll = () => {
      if (horizontal && !drag.current) {
        if (!frame) frame = requestAnimationFrame(flush);
        return;
      }
      if (frame) cancelAnimationFrame(frame);
      flush();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    // Without a sideways wheel (a mouse) the overlay must still be reachable: the pointer near
    // the scroller's bottom edge shows it, as an overlay scrollbar shows on hover.
    const onPointerMove = (e: PointerEvent) => {
      if (!horizontal || drag.current || !geometry.current || e.pointerType === "touch") return;
      if (e.clientY < el.getBoundingClientRect().bottom - HORIZONTAL_HOVER_EDGE) return;
      track.current?.setAttribute("data-active", "");
      scheduleHide();
    };
    if (horizontal) el.addEventListener("pointermove", onPointerMove, { passive: true });
    const observer = new ResizeObserver(() => {
      sync();
    });
    // The scroller's size does not change when its content grows (a Markdown preview reflowing),
    // so observe its children too, and again when they are replaced.
    const observe = () => {
      observer.disconnect();
      observer.observe(el);
      for (const child of el.children) observer.observe(child);
    };
    observe();
    const replaced = new MutationObserver(observe);
    replaced.observe(el, { childList: true });
    window.addEventListener("blur", endDrag);
    return () => {
      endDrag();
      window.removeEventListener("blur", endDrag);
      window.clearTimeout(hideTimer.current);
      cancelAnimationFrame(frame);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("pointermove", onPointerMove);
      observer.disconnect();
      replaced.disconnect();
    };
  }, [target, endDrag, horizontal, scheduleHide]);

  return (
    <div
      ref={track}
      className={horizontal ? styles.horizontalTrack : styles.track}
      data-horizontal-scrollbar={horizontal ? "" : undefined}
      aria-hidden
      onPointerLeave={horizontal ? scheduleHide : undefined}
      onPointerDown={(e) => {
        const el = target.current;
        const g = geometry.current;
        if (!el || !g || e.button !== 0 || drag.current) return;
        const point = horizontal ? e.clientX : e.clientY;
        const offset = horizontal ? el.scrollLeft : el.scrollTop;
        e.preventDefault();
        // A click on the track pages towards it, as the native scrollbar does.
        if (e.target !== thumb.current) {
          const rect = thumb.current!.getBoundingClientRect();
          const start = horizontal ? rect.left : rect.top;
          const end = horizontal ? rect.right : rect.bottom;
          if (point < start) scroll(el, offset - g.page);
          else if (point > end) scroll(el, offset + g.page);
          return;
        }
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = {
          pointerId: e.pointerId,
          point,
          offset,
          latest: point,
          frame: 0,
          unlock: lockScrollbarCursor(),
        };
        thumb.current!.dataset.dragging = "";
      }}
      onPointerMove={(e) => {
        const current = drag.current;
        if (current?.pointerId !== e.pointerId) return;
        current.latest = horizontal ? e.clientX : e.clientY;
        // Intermediate offsets in the same frame would re-render rows the user never sees.
        current.frame ||= requestAnimationFrame(scrollDrag);
      }}
      onPointerUp={(e) => {
        const current = drag.current;
        if (current?.pointerId !== e.pointerId) return;
        if (current.frame) {
          cancelAnimationFrame(current.frame);
          scrollDrag();
        }
        endDrag();
      }}
      onLostPointerCapture={(e) => {
        if (drag.current?.pointerId === e.pointerId) endDrag();
      }}
    >
      <div ref={thumb} className={horizontal ? styles.horizontalThumb : styles.thumb} />
    </div>
  );
}

type Geometry = { range: number; max: number; page: number };

function sameSize(el: HTMLElement, { max, page }: Geometry, horizontal: boolean) {
  return horizontal
    ? el.clientWidth === page && el.scrollWidth - page === max
    : el.clientHeight === page && el.scrollHeight - page === max;
}

/** Positions the track over `el` and the thumb at its scroll offset; null when nothing scrolls. */
function layout(
  el: HTMLElement | null,
  t: HTMLElement | null,
  th: HTMLElement | null,
  horizontal: boolean,
): Geometry | null {
  if (!el || !t || !th) return null;
  const page = horizontal ? el.clientWidth : el.clientHeight;
  const total = horizontal ? el.scrollWidth : el.scrollHeight;
  const max = total - page;
  // WebKit rounds fractional viewport sizes; a single pixel of overflow is not a scroll range.
  const scrolls = max > 1;
  t.style.display = scrolls ? "" : "none";
  if (horizontal) {
    t.style.left = `${el.offsetLeft}px`;
    t.style.width = `${page}px`;
    if (!scrolls) t.removeAttribute("data-active");
  } else {
    t.style.top = `${el.offsetTop}px`;
    t.style.height = `${page}px`;
    el.toggleAttribute("data-scrollbar-shown", scrolls);
  }
  if (!scrolls) return null;

  const size = Math.max(MIN_THUMB, (page * page) / total);
  const geometry = { range: page - size, max, page };
  if (horizontal) th.style.width = `${size}px`;
  else th.style.height = `${size}px`;
  positionThumb(th, geometry, horizontal ? el.scrollLeft : el.scrollTop, horizontal);
  return geometry.range > 0 ? geometry : null;
}

function positionThumb(thumb: HTMLElement, { range, max }: Geometry, offset: number, horizontal: boolean) {
  const start = (Math.min(max, Math.max(0, offset)) / max) * range;
  thumb.style.transform = `translate${horizontal ? "X" : "Y"}(${start}px)`;
}

/**
 * Scrolls `el` and tells its scroll listeners at once. WebKit fires `scroll` for
 * a script scroll only at a later rendering step and may paint the new offset
 * first, so a virtual list would show a frame of blank rows mid-drag.
 */
export function scrollNow(el: HTMLElement, top: number, left = el.scrollLeft) {
  const beforeTop = el.scrollTop;
  const beforeLeft = el.scrollLeft;
  el.scrollTo({ top, left, behavior: "instant" });
  const moved = el.scrollTop !== beforeTop || el.scrollLeft !== beforeLeft;
  if (moved) el.dispatchEvent(new Event("scroll"));
  return moved;
}
