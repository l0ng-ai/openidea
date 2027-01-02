import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { reducedMotion } from "@/platform/motion";
import { Icon, Spinner } from "@/ui";
import { triggerHaptic } from "@/platform/haptics";
import styles from "./PullToRefresh.module.css";

const PULL_SLOP = 8;
const TRIGGER_PX = 48;
const MAX_PULL_PX = 72;

export function pullDistance(dy: number): number {
  if (dy <= 0) return 0;
  return Math.min(MAX_PULL_PX, Math.pow(dy, 0.78));
}

export function PullToRefresh({
  onRefresh,
  disabled = false,
  className,
  onScroll,
  children,
}: {
  onRefresh?: () => Promise<void> | void;
  disabled?: boolean;
  className?: string;
  onScroll?: () => void;
  children: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [armed, setArmed] = useState(false);
  const refreshingRef = useRef(false);
  const onRefreshRef = useRef(onRefresh);
  const enabled = !disabled && !!onRefresh;
  useLayoutEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !enabled) return;

    let start: { id: number; x: number; y: number } | null = null;
    let pulling = false;
    let currentPull = 0;
    let crossed = false;

    const applyTransform = (px: number, animate: boolean, active = px > 0) => {
      const content = contentRef.current;
      const indicator = indicatorRef.current;
      const transition = animate ? "transform var(--dur-slow) cubic-bezier(0.22, 1, 0.36, 1)" : "none";
      if (content) {
        content.style.willChange = active ? "transform" : "";
        content.style.transition = transition;
        content.style.transform = px > 0 ? `translateY(${px}px)` : "";
      }
      if (indicator) {
        const progress = Math.min(1, px / TRIGGER_PX);
        indicator.style.willChange = active ? "transform, opacity" : "";
        indicator.style.transition = animate
          ? "transform var(--dur-slow) cubic-bezier(0.22, 1, 0.36, 1), opacity var(--dur) var(--ease)"
          : "none";
        indicator.style.opacity = px > 2 ? String(Math.min(1, progress * 1.15)) : "0";
        const deg = reducedMotion() ? 0 : Math.round(progress * 180);
        indicator.style.transform = `translateY(${Math.max(0, px - 28)}px) rotate(${deg}deg)`;
      }
    };

    const onTouchStart = (event: TouchEvent) => {
      if (refreshingRef.current || event.touches.length !== 1 || el.scrollTop > 0) return;
      const t = event.touches[0]!;
      start = { id: t.identifier, x: t.clientX, y: t.clientY };
      pulling = false;
      currentPull = 0;
      crossed = false;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!start || refreshingRef.current) return;
      const t = event.touches[0];
      if (!t || event.touches.length !== 1 || t.identifier !== start.id) {
        start = null;
        if (pulling) {
          pulling = false;
          applyTransform(0, true, false);
          setArmed(false);
        }
        return;
      }
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (!pulling) {
        if (Math.hypot(dx, dy) < PULL_SLOP) return;
        if (dy <= 0 || dy <= Math.abs(dx) * 1.4 || el.scrollTop > 0) {
          start = null;
          return;
        }
        pulling = true;
      }
      if (event.cancelable) event.preventDefault();
      currentPull = pullDistance(dy);
      applyTransform(currentPull, false, true);
      const nowCrossed = currentPull >= TRIGGER_PX;
      if (nowCrossed !== crossed) {
        crossed = nowCrossed;
        setArmed(nowCrossed);
        if (nowCrossed) triggerHaptic("selection");
      }
    };

    const finish = () => {
      if (!start) return;
      start = null;
      if (!pulling) return;
      pulling = false;
      const shouldRefresh = currentPull >= TRIGGER_PX && !!onRefreshRef.current;
      currentPull = 0;
      crossed = false;
      setArmed(false);
      if (!shouldRefresh) {
        applyTransform(0, true, false);
        return;
      }
      triggerHaptic("confirm");
      refreshingRef.current = true;
      setRefreshing(true);
      applyTransform(40, true, true);
      void Promise.resolve(onRefreshRef.current?.())
        .catch(() => {})
        .finally(() => {
          refreshingRef.current = false;
          setRefreshing(false);
          applyTransform(0, true, false);
        });
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", finish);
    el.addEventListener("touchcancel", finish);
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", finish);
      el.removeEventListener("touchcancel", finish);
      if (pulling) {
        applyTransform(0, true, false);
        setArmed(false);
      }
    };
  }, [enabled]);

  return (
    <div ref={scrollRef} className={clsx(styles.scroller, className)} onScroll={onScroll}>
      <div
        ref={indicatorRef}
        className={clsx(styles.indicator, armed && styles.armed, refreshing && styles.refreshing)}
        aria-hidden={!refreshing}
      >
        {refreshing ? <Spinner size={15} /> : <Icon name="refresh" size={15} />}
      </div>
      <div ref={contentRef} className={styles.content}>
        {children}
      </div>
    </div>
  );
}
