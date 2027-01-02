/**
 * Anchored popover: portal + flip/shift positioning, Escape / outside-click /
 * window-deactivation dismissal (top-most popup only for Escape), optional
 * focus trap and focus restore, optional title-bar dragging and edge resizing.
 */
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  autoUpdate,
  flip,
  offset as offsetMw,
  shift,
  size as sizeMw,
  useFloating,
  type Middleware,
  type Placement,
  type VirtualElement,
} from "@floating-ui/react-dom";
import { screenInsets } from "./screenInsets";
import { lockDragCursor } from "./dragCursor";
import { useExitFade } from "./exitFade";
import { FOCUSABLE, onWindowDeactivate, openLayer, trapTab } from "./popupState";
import { tx } from "@/platform/i18n";
import styles from "./Popup.module.css";
import { PopupDocument } from "./popupDocument";

/** Layer ids of the popups a component is rendered inside: a dialog opened there leaves them open. */
export const PopupAncestry = createContext<readonly RefObject<number | null>[]>([]);

export type PopupAnchor =
  | Element
  | VirtualElement
  | RefObject<Element | null>
  | { x: number; y: number }
  | "center"
  | "top-center"
  | null;

export interface PopupProps {
  open: boolean;
  onClose: (reason: "escape" | "outside" | "action") => void;
  anchor: PopupAnchor;
  placement?: Placement;
  offset?: number;
  /** Fit the initial placement, then keep the current position unless the popup no longer fits. */
  fitToScreen?: boolean;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  role?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  /** Keep Tab inside the popup. */
  trapFocus?: boolean;
  /** Focus on open: `true` = first `[data-autofocus]`/focusable/the popup itself; `false` = leave focus. */
  autoFocus?: boolean;
  restoreFocus?: boolean;
  closeOnOutsideClick?: boolean;
  /** Close (as "outside") when the app window loses focus, like IDEA popups (default true). */
  closeOnDeactivate?: boolean;
  /** Match the anchor's width (dropdowns). */
  matchWidth?: boolean;
  /** Limit an anchored popup to its anchor's width plus this many pixels. */
  maxWidthOverAnchor?: number;
  /** Plain surface without border/shadow styling. */
  unstyled?: boolean;
  /** Move by descendants marked `data-popup-drag`, except interactive controls. */
  draggable?: boolean;
  /**
   * `both`: the two edges away from the anchor and their corner resize the popup (IDEA's resizable
   * popups): right and bottom for one below its anchor, top for one that opened above it, left for
   * one aligned to the anchor's end. For a popup whose content doesn't scroll the popup itself.
   */
  resizable?: "both";
  minWidth?: number;
  minHeight?: number;
  /** Size to open at, such as one remembered from `onResized`. While a size applies the popup has `data-resized`. */
  initialSize?: { w: number; h: number } | null;
  /** Called before the first size change of a manual resize gesture. */
  onResizeStart?: () => void;
  /** The size a resize ended at. */
  onResized?: (size: { w: number; h: number }) => void;
}

type ResizeX = "left" | "right";
type ResizeY = "top" | "bottom";

const TEXT_FIELD =
  "input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, [contenteditable]:not([contenteditable='false'])";
const isTouchScreen = () => document.documentElement.hasAttribute("data-touch");

// A touch can synthesize a click after dismissal has unmounted the popup. Keep native
// scrolling and let a new gesture (or keyboard activation) through immediately.
function consumeOutsideTap(event: PointerEvent, doc: Document) {
  event.stopPropagation();
  event.preventDefault();
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const clear = () => controller.abort();
  doc.addEventListener("pointerdown", clear, options);
  doc.addEventListener("pointercancel", clear, options);
  // WebKit also sends compatibility mouse events unless the touch itself is cancelled.
  doc.addEventListener(
    "touchend",
    (end) => {
      end.preventDefault();
      end.stopPropagation();
      clear();
    },
    { ...options, passive: false },
  );
  doc.addEventListener(
    "click",
    (click) => {
      clear();
      if (!click.detail) return;
      click.preventDefault();
      click.stopImmediatePropagation();
    },
    options,
  );
}

/** Space kept from the window's edges: 6px past the status bar, notch and keyboard of a phone. */
const edgePadding = () => {
  const i = screenInsets();
  return { top: i.top + 6, right: i.right + 6, bottom: i.bottom + 6, left: i.left + 6 };
};

type Scrolled = { element: Element; top: number }[];

/** `popup` and the lists in it that are scrolled: at their natural height they go back to the top. */
const scrolledIn = (popup: HTMLElement): Scrolled =>
  [popup, ...popup.querySelectorAll("*")]
    .filter((element) => element.scrollTop > 0)
    .map((element) => ({ element, top: element.scrollTop }));

const measureNaturalHeight: Middleware = {
  name: "measureNaturalHeight",
  fn({ elements, middlewareData }) {
    // Keep the new cap through internal flip/size restarts, not through the next update.
    if (middlewareData.measureNaturalHeight) return {};
    const limited = !!elements.floating.style.maxHeight;
    const scrolled = limited ? scrolledIn(elements.floating) : [];
    elements.floating.style.removeProperty("overflow-y");
    const previousLimit = elements.floating.style.removeProperty("max-height");
    return { data: { scrolled }, reset: previousLimit ? { rects: true } : undefined };
  },
};

function watchPopupSize(reference: Element | VirtualElement, floating: HTMLElement, update: () => void) {
  // Positioning writes the popup's size limits. Defer those writes outside the resize observer's delivery.
  let frame = 0;
  let placed = false;
  const stop = autoUpdate(reference, floating, () => {
    // The first placement runs at once, so the popup opens where it stays.
    if (!placed) {
      placed = true;
      update();
      return;
    }
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      update();
    });
  });
  return () => {
    stop();
    cancelAnimationFrame(frame);
  };
}

function toReference(anchor: PopupAnchor): Element | VirtualElement | null {
  if (!anchor || typeof anchor === "string") return null;
  if ("current" in anchor) return anchor.current;
  if ("getBoundingClientRect" in anchor) return anchor;
  const { x, y } = anchor;
  return {
    getBoundingClientRect: () => ({ x, y, left: x, top: y, right: x, bottom: y, width: 0, height: 0 }),
  };
}

export function Popup(props: PopupProps) {
  if (!props.open) return null;
  return <PopupInner {...props} />;
}

function PopupInner({
  onClose,
  anchor,
  placement = "bottom-start",
  offset = 4,
  fitToScreen = false,
  children,
  className,
  style,
  role = "dialog",
  trapFocus = false,
  autoFocus = true,
  restoreFocus = true,
  closeOnOutsideClick = true,
  closeOnDeactivate = true,
  matchWidth = false,
  maxWidthOverAnchor,
  unstyled = false,
  draggable = false,
  resizable,
  minWidth = 200,
  minHeight = 120,
  initialSize,
  onResizeStart,
  onResized,
  ...aria
}: PopupProps) {
  const document = useContext(PopupDocument) ?? globalThis.document;
  const window = document.defaultView!;
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const moved = position !== null;
  const centered = typeof anchor === "string" && !moved;
  const topCentered = centered && anchor === "top-center";
  const reference = toReference(position ?? anchor);
  const hasInlineMaxHeight = style?.maxHeight != null && style.maxHeight !== "";
  const atPoint = !!anchor && typeof anchor === "object" && "x" in anchor && !("getBoundingClientRect" in anchor);
  // Where a resized popup stays: flipping again mid-gesture would move its anchored corner.
  // Held by `bottom` / `right` rather than repositioned, which runs a frame late and jitters.
  const [pinned, setPinned] = useState<{ placement: Placement; style: CSSProperties } | null>(null);
  const fittedPosition = useRef<{
    anchor: PopupAnchor;
    x: number;
    y: number;
  } | null>(null);
  const middleware = useMemo(() => {
    const preservePosition: Middleware = {
      name: "preservePosition",
      options: anchor,
      fn: () =>
        fittedPosition.current?.anchor === anchor ? { x: fittedPosition.current.x, y: fittedPosition.current.y } : {},
    };
    const rememberPosition: Middleware = {
      name: "rememberPosition",
      fn({ x, y }) {
        fittedPosition.current = { anchor, x, y };
        return {};
      },
    };
    return [
      offsetMw(moved ? 0 : offset),
      hasInlineMaxHeight ? null : measureNaturalHeight,
      moved || fitToScreen || pinned ? null : flip(() => ({ padding: edgePadding() })),
      fitToScreen && !moved ? preservePosition : null,
      // At a point (a context menu) nothing is covered by moving up: fit the screen before scrolling.
      shift(() => ({ padding: edgePadding(), crossAxis: atPoint || moved || fitToScreen })),
      sizeMw(() => ({
        padding: edgePadding(),
        apply({ rects, elements, availableHeight, availableWidth, middlewareData }) {
          const floatingStyle = elements.floating.style;
          const maxHeight = Math.max(fitToScreen ? 0 : 120, availableHeight);
          if (!hasInlineMaxHeight && (rects.floating.height > maxHeight || floatingStyle.maxHeight)) {
            floatingStyle.maxHeight = `${maxHeight}px`;
            // A popup as wide as its content: a scrollbar that only appears on overflow takes its
            // width from the content (menu labels get cut). Always shown, it widens the popup instead.
            if (rects.floating.height > maxHeight && !(fitToScreen && resizable)) floatingStyle.overflowY = "scroll";
            const scrolled = (middlewareData.measureNaturalHeight?.scrolled ?? []) as Scrolled;
            for (const { element, top } of scrolled) element.scrollTop = top;
          }
          const anchorLimit = maxWidthOverAnchor === undefined ? Infinity : rects.reference.width + maxWidthOverAnchor;
          const width = Math.max(0, Math.min(availableWidth, anchorLimit));
          floatingStyle.maxWidth = `${width}px`;
          if (matchWidth) floatingStyle.minWidth = `${Math.min(rects.reference.width, width)}px`;
        },
      })),
      fitToScreen && !moved ? rememberPosition : null,
    ];
  }, [
    anchor,
    hasInlineMaxHeight,
    offset,
    matchWidth,
    maxWidthOverAnchor,
    atPoint,
    moved,
    fitToScreen,
    pinned,
    resizable,
  ]);
  const {
    refs,
    floatingStyles,
    isPositioned,
    placement: placed,
  } = useFloating({
    placement: moved ? "bottom-start" : (pinned?.placement ?? placement),
    strategy: "fixed",
    transform: false,
    middleware,
    elements: { reference },
    whileElementsMounted: resizable || maxWidthOverAnchor !== undefined ? watchPopupSize : autoUpdate,
  });
  const elRef = useRef<HTMLDivElement | null>(null);
  useExitFade(elRef);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });
  // Read while rendering: content such as a menu focuses itself before any effect here runs.
  const [previous] = useState(() => document.activeElement as HTMLElement | null);
  const layerId = useRef<number | null>(null);
  const outer = useContext(PopupAncestry);
  const ancestry = useMemo(() => [...outer, layerId], [outer]);
  const [size, setSize] = useState(() => (resizable && initialSize) || null);
  // The held distances are stale in a resized window: position the popup afresh.
  useEffect(() => {
    const release = () => setPinned(null);
    window.addEventListener("resize", release);
    return () => window.removeEventListener("resize", release);
  }, [window]);
  const cancelDrag = useRef<(() => void) | null>(null);
  const cancelResize = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      cancelDrag.current?.();
      cancelResize.current?.();
    },
    [],
  );

  useEffect(() => {
    const layer = openLayer(() => elRef.current, closeOnDeactivate ? () => onCloseRef.current("outside") : undefined);
    layerId.current = layer.id;

    const onKey = (e: KeyboardEvent) => {
      if (!layer.isTop()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCloseRef.current("escape");
      } else if (e.key === "Tab" && trapFocus && elRef.current) {
        trapTab(e, elRef.current);
      }
    };
    const onPointer = (e: PointerEvent) => {
      if (!closeOnOutsideClick) return;
      const target = e.target as Node;
      if (layer.containsFromHere(target)) return;
      const ref = toReference(anchor);
      if (ref instanceof Element && ref.contains(target)) return;
      if (e.pointerType === "touch" && document.documentElement.dataset.formFactor === "phone") {
        consumeOutsideTap(e, document);
      }
      onCloseRef.current("outside");
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer, true);
    const stopDeactivate = closeOnDeactivate
      ? onWindowDeactivate(() => onCloseRef.current("outside"), window)
      : undefined;
    return () => {
      stopDeactivate?.();
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer, true);
      layer.release();
      const el = elRef.current;
      const active = document.activeElement;
      if (
        restoreFocus &&
        previous?.isConnected &&
        (!active || active === document.body || el?.contains(active) || !active.isConnected)
      ) {
        previous.focus({ preventScroll: true });
      }
    };
    // Anchor identity changes must not re-run open/close bookkeeping.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    // On a touch screen a focused text field brings up the keyboard, which covers half the
    // screen and pushes the popup aside: the popup takes focus instead, until a field is tapped.
    const touch = isTouchScreen();
    const active = document.activeElement;
    if (touch && active instanceof HTMLElement && el.contains(active) && active.matches(TEXT_FIELD)) {
      el.focus({ preventScroll: true });
    }
    if (!autoFocus) return;
    const target =
      el.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ??
      el.querySelector<HTMLElement>(FOCUSABLE) ??
      el;
    (touch && target.matches(TEXT_FIELD) ? el : target).focus({ preventScroll: true });
    if (!el.contains(document.activeElement)) el.focus({ preventScroll: true });
  }, [autoFocus, document]);

  const drag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = elRef.current;
    const target = e.target;
    if (e.button !== 0 || !el || !(target instanceof Element) || !el.contains(target)) return;
    if (
      !target.closest("[data-popup-drag]") ||
      target.closest('button, input, label, a, select, textarea, [contenteditable], [role="button"], [role="combobox"]')
    )
      return;
    e.preventDefault();
    cancelDrag.current?.();
    const releaseCursor = lockDragCursor("move");
    const start = { x: e.clientX, y: e.clientY };
    const rect = el.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      if (!(ev.buttons & 1)) return up();
      setPosition({
        x: Math.max(6, Math.min(rect.left + ev.clientX - start.x, window.innerWidth - rect.width - 6)),
        y: Math.max(6, Math.min(rect.top + ev.clientY - start.y, window.innerHeight - rect.height - 6)),
      });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("blur", up);
      releaseCursor();
      cancelDrag.current = null;
    };
    cancelDrag.current = up;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("blur", up);
  };

  // The handles go on the sides that are free to move. A centred, dragged or `fitToScreen`
  // popup is held by its top-left corner.
  const [side, align] = placed.split("-");
  const held = centered || moved || fitToScreen;
  const resizeX: ResizeX = !held && (side === "left" || (side !== "right" && align === "end")) ? "left" : "right";
  const resizeY: ResizeY = !held && (side === "top" || (side !== "bottom" && align === "end")) ? "top" : "bottom";

  const resize = (x: ResizeX | null, y: ResizeY | null) => (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = elRef.current;
    if (e.button !== 0 || !el) return;
    e.preventDefault();
    cancelResize.current?.();
    const diagonal = (x === "left") === (y === "top") ? "nwse-resize" : "nesw-resize";
    const releaseCursor = lockDragCursor(x && y ? diagonal : x ? "ew-resize" : "ns-resize");
    const start = { x: e.clientX, y: e.clientY };
    const rect = el.getBoundingClientRect();
    let last: { w: number; h: number } | null = null;
    const move = (ev: PointerEvent) => {
      if (!(ev.buttons & 1)) return up();
      const dx = x === "left" ? start.x - ev.clientX : x ? ev.clientX - start.x : 0;
      const dy = y === "top" ? start.y - ev.clientY : y ? ev.clientY - start.y : 0;
      if (!last) {
        onResizeStart?.();
        setPinned((previous) => ({
          placement: placed,
          style: {
            ...previous?.style,
            ...(x === "left"
              ? { left: "auto", right: window.innerWidth - rect.right }
              : x === "right" && !centered
                ? { left: rect.left }
                : undefined),
            ...(y === "top"
              ? { top: "auto", bottom: window.innerHeight - rect.bottom }
              : y === "bottom" && !centered
                ? { top: rect.top }
                : undefined),
          },
        }));
      }
      // A top-centered popup grows equally on both sides as its right edge follows the pointer.
      const maxWidth = topCentered
        ? window.innerWidth - 12
        : (x === "left" ? rect.right : window.innerWidth - rect.left) - 6;
      last = {
        w: Math.min(Math.max(rect.width + (topCentered ? 2 * dx : dx), minWidth), maxWidth),
        h: Math.min(
          Math.max(rect.height + dy, minHeight),
          (y === "top" ? rect.bottom : window.innerHeight - rect.top) - 6,
        ),
      };
      setSize(last);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("blur", up);
      releaseCursor();
      cancelResize.current = null;
    };
    const up = () => {
      cleanup();
      if (last) onResized?.(last);
    };
    cancelResize.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("blur", up);
  };

  return createPortal(
    <div
      ref={(node) => {
        elRef.current = node;
        refs.setFloating(node);
      }}
      data-popup=""
      role={role}
      aria-label={aria["aria-label"]}
      aria-describedby={aria["aria-describedby"]}
      tabIndex={-1}
      onPointerDown={draggable ? drag : undefined}
      className={clsx(
        styles.popup,
        centered && styles.centered,
        topCentered && styles.topCentered,
        !unstyled && styles.surface,
        className,
      )}
      data-positioned={centered || isPositioned || undefined}
      data-resized={size ? "" : undefined}
      style={{
        ...(!centered && floatingStyles),
        ...(size && { width: size.w, height: size.h }),
        ...(!moved && pinned?.style),
        ...style,
      }}
    >
      <PopupAncestry.Provider value={ancestry}>{children}</PopupAncestry.Provider>
      {resizable && (
        <>
          <div
            className={resizeX === "left" ? styles.resizeLeft : styles.resizeRight}
            aria-hidden
            onPointerDown={resize(resizeX, null)}
          />
          <div
            className={resizeY === "top" ? styles.resizeTop : styles.resizeBottom}
            aria-hidden
            onPointerDown={resize(null, resizeY)}
          />
          <div
            className={styles.resizeCorner}
            data-x={resizeX}
            data-y={resizeY}
            role="separator"
            aria-label={tx("Resize")}
            onPointerDown={resize(resizeX, resizeY)}
          />
        </>
      )}
    </div>,
    document.body,
  );
}
