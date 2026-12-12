import { reducedMotion } from "@/platform/motion";

/**
 * One-finger swipe that drags an element along with the finger and either slides it out
 * (completing the swipe) or springs it back, as iOS's back swipe and sheet dismissal do.
 */

/** Movement before a touch counts as a swipe or as something else (a scroll, a tap). */
const SLOP = 8;
const SLIDE_MS = 220;

/** Whether a swipe that moved `distance` px of an element `size` px long, at `velocity` px/ms, completes. */
export function swipeCompletes(distance: number, velocity: number, size: number): boolean {
  if (distance <= 0 || velocity < -0.5) return false;
  return distance > size * 0.35 || (velocity > 0.5 && distance > 24);
}

export interface SwipeOptions {
  /** `x`: towards the right; `y`: downwards. */
  axis: "x" | "y";
  /** Whether a touch starting here may become a swipe. */
  accept: (touch: Touch, event: TouchEvent) => boolean;
  /** The element that follows the finger, looked up when the swipe starts. */
  target: () => HTMLElement | null;
  /** Runs once the element has slid out. */
  complete: () => void;
}

interface Sample {
  d: number;
  t: number;
}

export function installSwipe(root: HTMLElement | Window, options: SwipeOptions): () => void {
  let start: Touch | null = null;
  let el: HTMLElement | null = null;
  let samples: Sample[] = [];
  let cancelSlide: (() => void) | undefined;
  const horizontal = options.axis === "x";
  const along = (t: Touch) => (horizontal ? t.clientX - start!.clientX : t.clientY - start!.clientY);
  const across = (t: Touch) => (horizontal ? t.clientY - start!.clientY : t.clientX - start!.clientX);
  const place = (target: HTMLElement, d: number) => {
    target.style.translate = horizontal ? `${d}px 0` : `0 ${d}px`;
  };
  const reset = (target: HTMLElement) => {
    target.style.removeProperty("translate");
    target.style.removeProperty("transition");
    target.removeAttribute("data-swiping");
  };
  const stopTracking = () => {
    start = null;
    root.removeEventListener("touchend", onEnd);
    root.removeEventListener("touchcancel", onCancel);
  };
  const settle = (done: boolean, size: number, distance: number, velocity: number) => {
    const target = el!;
    const remaining = done ? size - distance : distance;
    const duration = Math.min(SLIDE_MS, Math.max(90, remaining / Math.max(1, done ? velocity : -velocity)));
    const cleanup = () => {
      clearTimeout(timer);
      target.removeEventListener("transitionend", onTransition);
      cancelSlide = undefined;
      el = null;
      reset(target);
    };
    const finish = () => {
      const complete = done && options.target() === target;
      cleanup();
      if (complete) options.complete();
    };
    const onTransition = (event: TransitionEvent) => {
      if (event.target === target && event.propertyName === "translate") finish();
    };
    const timer = setTimeout(finish, duration + 50);
    if (reducedMotion() || remaining <= 0) return finish();
    cancelSlide = cleanup;
    target.style.transition = `translate ${duration}ms var(--ease)`;
    place(target, done ? size : 0);
    target.addEventListener("transitionend", onTransition);
  };
  const onCancel = () => {
    stopTracking();
    if (el) settle(false, 0, Math.max(0, samples.at(-1)?.d ?? 0), 0);
  };
  const onStart = (event: Event) => {
    const e = event as TouchEvent;
    if (start) onCancel();
    if (el || e.touches.length !== 1) return;
    const touch = e.touches[0]!;
    if (!options.accept(touch, e)) return;
    start = touch;
    samples = [];
    root.addEventListener("touchend", onEnd);
    root.addEventListener("touchcancel", onCancel);
  };
  const onMove = (event: Event) => {
    const e = event as TouchEvent;
    if (!start) return;
    const touch = e.touches[0];
    if (
      e.touches.length !== 1 ||
      !touch ||
      touch.identifier !== start.identifier ||
      !e.cancelable ||
      e.defaultPrevented
    )
      return onCancel();
    const d = along(touch);
    if (!el) {
      if (Math.abs(d) < SLOP && Math.abs(across(touch)) < SLOP) return;
      // Commit to one direction until lift, even if the finger changes course.
      if (d <= Math.abs(across(touch)) * 1.2) return stopTracking();
      el = options.target();
      if (!el) return stopTracking();
      el.dataset.swiping = options.axis;
      el.style.transition = "none";
    }
    e.preventDefault();
    const now = performance.now();
    samples.push({ d, t: now });
    samples = samples.filter((s) => now - s.t < 100);
    place(el, Math.max(0, d));
  };
  const onEnd = (event: Event) => {
    const touch = (event as TouchEvent).changedTouches[0];
    if (!start || !touch || touch.identifier !== start.identifier) return onCancel();
    const d = Math.max(0, along(touch));
    stopTracking();
    if (!el) return;
    const now = performance.now();
    const first = samples.find((s) => now - s.t < 100);
    const velocity = first && now > first.t ? (d - first.d) / (now - first.t) : 0;
    const size = horizontal ? el.offsetWidth : el.offsetHeight;
    settle(swipeCompletes(d, velocity, size), size, d, velocity);
  };

  root.addEventListener("touchstart", onStart, { passive: true });
  // WebKit decides whether touchmove can be cancelled before it dispatches touchstart.
  root.addEventListener("touchmove", onMove, { passive: false });
  return () => {
    root.removeEventListener("touchstart", onStart);
    root.removeEventListener("touchmove", onMove);
    stopTracking();
    cancelSlide?.();
    if (el) reset(el);
  };
}

/** Whether `target` or a parent of it below `within` is scrolled down from its top. */
export function scrolledFromTop(target: Element | null, within: Element): boolean {
  for (let node = target; node; node = node.parentElement) {
    if (node.scrollTop > 0) return true;
    if (node === within) break;
  }
  return false;
}

/** iPhone and iPad, where the app gives the back swipe itself (Android's system does it). */
export function isIOSDevice(): boolean {
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}
