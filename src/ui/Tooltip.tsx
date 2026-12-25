/**
 * Tooltips are attribute-driven: any element with `data-tooltip` (and optional
 * `data-tooltip-shortcut`) gets one, shown by the single `<TooltipHost/>` after
 * 600ms of hover. Hidden on scroll, key press, pointer down or leave.
 *
 * Text cut off with an ellipsis gets one too, showing it whole, while it is cut off and
 * has no tooltip or `title` of its own. An element with `data-tooltip-clipped` (a row whose
 * end the panel cuts off, say) shows that text while its content is clipped or ellipsised.
 *
 * A target with `data-tooltip-delay="full"` always waits the full delay and neither
 * inherits nor contributes to the warm switching between recently shown tooltips.
 */
import { useContext, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { createPortal } from "react-dom";
import { computePosition, flip, offset, shift } from "@floating-ui/react-dom";
import { PopupDocument } from "./popupDocument";
import styles from "./Tooltip.module.css";
import { tx } from "@/platform/i18n";

export const TOOLTIP_DELAY = 600;
const WARM_MS = 400;

/** `verbatim`: `text` is shown as written (already translated, or a plugin's own text). */
export function tooltipAttrs(text: string | undefined, shortcut?: string, verbatim?: boolean): Record<string, string> {
  if (!text) return {};
  const attrs: Record<string, string> = { "data-tooltip": text };
  if (shortcut) attrs["data-tooltip-shortcut"] = shortcut;
  if (verbatim) attrs["data-tooltip-verbatim"] = "";
  return attrs;
}

/** How far up from the hovered node an ellipsised text is looked for. */
const TRUNCATED_DEPTH = 4;

/** The element whose text is cut off with an ellipsis around `node`, up to `stop`, if any. */
function truncatedText(node: Element | null, stop: Element | null): HTMLElement | null {
  if (stop?.hasAttribute("data-no-tooltip")) return null;
  let found: HTMLElement | null = null;
  for (let el = node, depth = 0; el instanceof HTMLElement && depth < TRUNCATED_DEPTH; el = el.parentElement, depth++) {
    // A native tooltip shows instead, or the element opts out of auto-ellipsis tooltips.
    if (el.getAttribute("title") || el.hasAttribute("data-no-tooltip")) return null;
    if (!found && isTruncated(el)) found = el;
    if (el === stop) break;
  }
  return found;
}

const isTruncated = (el: HTMLElement) =>
  getComputedStyle(el).textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth && !!el.textContent?.trim();

/** Whether the content of `el` runs past the visible part of a scrolling or clipping ancestor, or is ellipsised. */
function isClipped(el: HTMLElement): boolean {
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  const content = range.getBoundingClientRect();
  let left = 0;
  let right = el.ownerDocument.defaultView!.innerWidth;
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (getComputedStyle(p).overflowX === "visible") continue;
    const box = p.getBoundingClientRect();
    left = Math.max(left, box.left + p.clientLeft);
    right = Math.min(right, box.left + p.clientLeft + p.clientWidth);
  }
  if (content.left < left - 0.5 || content.right > right + 0.5) return true;
  return [...el.querySelectorAll<HTMLElement>("*")].some(isTruncated);
}

interface TooltipContent {
  text: string;
  note?: string;
  shortcut?: string;
}

/**
 * What the tooltip of `el` shows: its own text, and the whole of `cut`'s text while that is
 * cut off (with its own text beside it, when that says something else).
 */
function tooltipText(el: HTMLElement, cut: HTMLElement | null, owner: HTMLElement | null): TooltipContent | undefined {
  const clipped = el.dataset.tooltipClipped;
  if (clipped !== undefined) {
    if (!isClipped(el)) return undefined;
    const note = owner?.dataset.tooltip && tx(owner.dataset.tooltip);
    return { text: clipped, note: note && note !== clipped ? note : undefined };
  }
  const own = el.dataset.tooltipVerbatim === undefined ? tx(el.dataset.tooltip) : el.dataset.tooltip;
  const shortcut = el.dataset.tooltipShortcut;
  const whole = cut?.isConnected && isTruncated(cut) ? cut.textContent!.trim().replace(/\s+/g, " ") : undefined;
  if (!whole) return own ? { text: own, shortcut } : undefined;
  return { text: whole, note: own && !own.includes(whole) ? own : undefined, shortcut };
}

interface Shown {
  text: string;
  note?: string;
  shortcut?: string;
  x: number;
  y: number;
  placed: boolean;
  stripe?: "left" | "right";
  /** Below the anchor's start: a clipped row's start is the part in view. */
  start?: boolean;
}

export function TooltipHost() {
  const document = useContext(PopupDocument) ?? globalThis.document;
  const window = document.defaultView!;
  const [shown, setShown] = useState<Shown | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastHidden = -Infinity;
    let visible = false;
    // A scroll can move new content under a stationary pointer, which fires `pointerover` without
    // `pointermove`. Remember that a scroll happened and where the pointer was so those events do not
    // rescan truncated text and arm a tooltip while the page did not move under the pointer by hand.
    let scrolled = false;
    let hasPointer = false;
    let pointerX = 0;
    let pointerY = 0;

    const cancelTimer = () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
    };

    // A target marked full-delay always waits its own full delay and never inherits
    // or contributes to the warm switching state.
    const usesFullDelay = (el: HTMLElement) => el.dataset.tooltipDelay === "full";

    const hide = () => {
      cancelTimer();
      if (visible && anchorRef.current && !usesFullDelay(anchorRef.current)) lastHidden = performance.now();
      visible = false;
      anchorRef.current = null;
      setShown(null);
    };

    const show = (el: HTMLElement, cut: HTMLElement | null, owner: HTMLElement | null) => {
      const shows = el.isConnected ? tooltipText(el, cut, owner) : undefined;
      if (!shows) return;
      visible = true;
      anchorRef.current = el;
      const stripe = el.dataset.tooltipStripe;
      setShown({
        text: shows.text,
        note: shows.note,
        shortcut: shows.shortcut,
        x: -9999,
        y: -9999,
        placed: false,
        stripe: stripe === "left" || stripe === "right" ? stripe : undefined,
        start: el.dataset.tooltipClipped !== undefined,
      });
    };

    const onPointerMove = (e: PointerEvent) => {
      hasPointer = true;
      pointerX = e.clientX;
      pointerY = e.clientY;
      scrolled = false;
    };

    const onScroll = () => {
      scrolled = true;
      hide();
    };

    const onOver = (e: PointerEvent) => {
      const target = e.target as Element | null;
      const samePointer = hasPointer && pointerX === e.clientX && pointerY === e.clientY;
      hasPointer = true;
      pointerX = e.clientX;
      pointerY = e.clientY;
      if (scrolled && samePointer) return;
      scrolled = false;
      const owner = target?.closest?.<HTMLElement>("[data-tooltip]") ?? null;
      // Cut-off text inside an element with a tooltip shows in that tooltip.
      const cut = truncatedText(target, owner);
      // A row cut off by its panel shows its whole text wherever it is hovered.
      const row = target?.closest?.<HTMLElement>("[data-tooltip-clipped]") ?? null;
      const el = (row && isClipped(row) ? row : null) ?? owner ?? cut;
      if (!el) return;
      if (el === anchorRef.current) return;
      cancelTimer();
      const fullDelay = usesFullDelay(el);
      if (fullDelay) {
        // Drop a previous target's tooltip at once and restart the full delay for this one.
        visible = false;
        lastHidden = -Infinity;
        setShown(null);
      } else if (visible) {
        show(el, cut, owner);
        return;
      }
      const warm = !fullDelay && performance.now() - lastHidden < WARM_MS;
      anchorRef.current = el;
      timer = setTimeout(
        () => {
          timer = undefined;
          show(el, cut, owner);
        },
        warm ? 0 : TOOLTIP_DELAY,
      );
    };

    const onOut = (e: PointerEvent) => {
      const el = anchorRef.current;
      if (!el) return;
      const to = e.relatedTarget as Node | null;
      if (to && el.contains(to)) return;
      hide();
    };

    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerover", onOver);
    document.addEventListener("pointerout", onOut);
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("keydown", hide, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("wheel", onScroll, { capture: true, passive: true });
    window.addEventListener("blur", hide);
    return () => {
      cancelTimer();
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerover", onOver);
      document.removeEventListener("pointerout", onOut);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("keydown", hide, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("wheel", onScroll, true);
      window.removeEventListener("blur", hide);
    };
  }, [document, window]);

  useEffect(() => {
    if (!shown || shown.placed) return;
    const anchor = anchorRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip) return;
    let cancelled = false;
    void computePosition(anchor, tip, {
      placement:
        shown.stripe === "right" ? "left" : shown.stripe === "left" ? "right" : shown.start ? "bottom-start" : "bottom",
      strategy: "fixed",
      middleware: [
        offset(6),
        flip({ padding: 6, ...(shown.stripe && { fallbackAxisSideDirection: "end" }) }),
        shift({ padding: 6 }),
      ],
    }).then(({ x, y }) => {
      if (!cancelled) setShown((s) => (s ? { ...s, x, y, placed: true } : s));
    });
    return () => {
      cancelled = true;
    };
  }, [shown]);

  if (!shown) return null;
  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      className={clsx(styles.tooltip, shown.note && styles.withNote, shown.stripe && styles.stripe)}
      data-placed={shown.placed || undefined}
      style={{ left: shown.x, top: shown.y }}
    >
      <span className={styles.text}>{shown.text}</span>
      {shown.note && <span className={styles.note}>{shown.note}</span>}
      {shown.shortcut && <span className={styles.shortcut}>{shown.shortcut}</span>}
    </div>,
    document.body,
  );
}
