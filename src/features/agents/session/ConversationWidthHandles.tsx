/** Hover-revealed drag handles on both edges of the conversation column. */
import clsx from "clsx";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { useTx } from "@/platform/i18n";
import { lockDragCursor } from "@/ui";
import {
  CONVERSATION_HANDLE_HIT,
  CONVERSATION_WIDTH_LIMITS,
  conversationColumnGeometry,
  conversationPaneMetrics,
  conversationWidthCanResize,
  conversationWidthHandleGeometry,
  minimumConversationWidth,
  resetConversationWidth,
  resizeConversationFromPointer,
  stepConversationWidth,
  type ConversationPaneMetrics,
  type ConversationWidthSide,
  type ConversationWidthState,
} from "../conversationWidth";
import styles from "../Session.module.css";

interface ConversationWidthHandlesProps {
  hostRef: RefObject<HTMLElement | null>;
  width: number;
  fit: boolean;
  onPreview: (next: ConversationWidthState) => void;
  onCancelPreview: () => void;
  onCommit: (next: ConversationWidthState) => void;
}

interface ActiveDrag {
  pointerId: number;
  side: ConversationWidthSide;
  startX: number;
  startWidth: number;
  available: number;
  latest: ConversationWidthState | null;
  unlock: () => void;
}

const EMPTY_METRICS: ConversationPaneMetrics = {
  paneWidth: 0,
  available: 0,
  paddingLeft: 0,
  paddingRight: 0,
  navSize: 0,
};

const SIDES: readonly ConversationWidthSide[] = ["left", "right"];

export function ConversationWidthHandles({
  hostRef,
  width,
  fit,
  onPreview,
  onCancelPreview,
  onCommit,
}: ConversationWidthHandlesProps) {
  const tx = useTx();
  const [metrics, setMetrics] = useState<ConversationPaneMetrics>(EMPTY_METRICS);
  const drag = useRef<ActiveDrag | null>(null);
  const cancelRef = useRef(onCancelPreview);
  const [dragging, setDragging] = useState<ConversationWidthSide | null>(null);

  useEffect(() => {
    cancelRef.current = onCancelPreview;
  }, [onCancelPreview]);

  // Passive effects run after parent refs attach, unlike child layout effects.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const stream = host.querySelector<HTMLElement>("[data-conversation-stream]");
    if (!stream) return;
    const measure = () => {
      const next = conversationPaneMetrics(stream);
      setMetrics((prev) =>
        prev.paneWidth === next.paneWidth &&
        prev.available === next.available &&
        prev.paddingLeft === next.paddingLeft &&
        prev.paddingRight === next.paddingRight &&
        prev.navSize === next.navSize
          ? prev
          : next,
      );
    };
    measure();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resize?.observe(stream);
    window.addEventListener("resize", measure);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [hostRef]);

  useEffect(
    () => () => {
      const active = drag.current;
      if (!active) return;
      drag.current = null;
      active.unlock();
      cancelRef.current();
    },
    [],
  );

  useEffect(() => {
    if (conversationWidthCanResize(metrics.available) || !drag.current) return;
    drag.current.unlock();
    drag.current = null;
    setDragging(null);
    cancelRef.current();
  }, [metrics.available]);

  const finishDrag = useCallback(
    (commit: boolean, pointerId?: number) => {
      const active = drag.current;
      if (!active || (pointerId !== undefined && active.pointerId !== pointerId)) return;
      drag.current = null;
      active.unlock();
      setDragging(null);
      if (commit && active.latest) onCommit(active.latest);
      else onCancelPreview();
    },
    [onCancelPreview, onCommit],
  );

  if (!conversationWidthCanResize(metrics.available)) return null;

  const state = { width, fit };
  const column = conversationColumnGeometry(state, metrics);
  const handleGeometry = conversationWidthHandleGeometry(column, metrics);
  const minWidth = Math.min(CONVERSATION_WIDTH_LIMITS.min, metrics.available);
  const maxWidth = metrics.available;
  const wrapperStyle = {
    "--width-handle-hit": `${CONVERSATION_HANDLE_HIT}px`,
    "--conversation-left-handle-left": `${handleGeometry.left}px`,
    "--conversation-right-handle-left": `${handleGeometry.right}px`,
  } as CSSProperties;

  const startDrag = (side: ConversationWidthSide) => (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      side,
      startX: event.clientX,
      startWidth: column.width,
      available: metrics.available,
      latest: null,
      unlock: lockDragCursor("col-resize"),
    };
    setDragging(side);
  };

  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const next = resizeConversationFromPointer({
      side: active.side,
      startX: active.startX,
      clientX: event.clientX,
      startWidth: active.startWidth,
      available: active.available,
    });
    if (active.latest?.width === next.width && active.latest.fit === next.fit) return;
    active.latest = next;
    onPreview(next);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => finishDrag(true, event.pointerId);
  const cancelDrag = (event: ReactPointerEvent<HTMLDivElement>) => finishDrag(false, event.pointerId);

  const resizeWithKey = (side: ConversationWidthSide) => (event: ReactKeyboardEvent<HTMLDivElement>) => {
    let next: ConversationWidthState | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      next = stepConversationWidth(state, side, event.key, metrics.available);
    } else if (event.key === "Home") {
      next = minimumConversationWidth();
    } else if (event.key === "End") {
      next = { width, fit: true };
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (next.width !== width || next.fit !== fit) onCommit(next);
  };

  // The strips sit beside the scroller, so wheel events over them must be forwarded to it.
  const scrollStream = (event: ReactWheelEvent<HTMLDivElement>) => {
    const stream = hostRef.current?.querySelector<HTMLElement>("[data-conversation-stream]");
    if (!stream) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stream.clientHeight : 1;
    const delta = event.deltaY * unit;
    if (!delta) return;
    stream.scrollTop += delta;
  };

  return (
    <div className={styles.widthHandles} style={wrapperStyle}>
      {SIDES.map((side) => (
        <div
          key={side}
          className={clsx(styles.widthHandle, side === "left" ? styles.widthHandleLeft : styles.widthHandleRight)}
          role="separator"
          aria-orientation="vertical"
          aria-label={tx("Resize conversation width")}
          aria-valuemin={Math.round(minWidth)}
          aria-valuemax={Math.round(maxWidth)}
          aria-valuenow={Math.round(column.width)}
          tabIndex={0}
          data-side={side}
          data-dragging={dragging === side ? "" : undefined}
          onPointerDown={startDrag(side)}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={cancelDrag}
          onLostPointerCapture={cancelDrag}
          onDoubleClick={() => onCommit(resetConversationWidth())}
          onKeyDown={resizeWithKey(side)}
          onWheel={scrollStream}
        >
          <span className={styles.widthHandlePill} aria-hidden="true" />
        </div>
      ))}
    </div>
  );
}
