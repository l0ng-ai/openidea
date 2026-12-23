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
  /** The direction in which the finger must travel. Defaults to the positive axis direction. */
  direction?: "positive" | "negative";
  /** Whether a touch starting here may become a swipe. */
  accept: (touch: Touch, event: TouchEvent) => boolean;
  /** The element that follows the finger, looked up when the swipe starts. */
  target: () => HTMLElement | null;
  /** Runs once the element has slid out. */
  complete: () => void;
  /** Called with normalized progress (0..1) while dragging and settling. */
  onProgress?: (progress: number) => void;
}

interface Sample {
  d: number;
  t: number;
}

/** Continue at the current offset if a finger interrupts an entrance. */
function takeOverEntrance(target: HTMLElement, horizontal: boolean): number {
  if (!target.matches("[data-phone-detail], [data-entering], [data-dialog-backdrop], [data-phone-sheet='bottom']"))
    return 0;
  const entrance = target.getAnimations().find((a) => a instanceof CSSAnimation);
  if (!entrance) return 0;
  const transform = getComputedStyle(target).transform;
  entrance.finish();
  if (transform === "none") return 0;
  const matrix = new DOMMatrixReadOnly(transform);
  return horizontal ? matrix.m41 : matrix.m42;
}

export function installSwipe(root: HTMLElement | Window, options: SwipeOptions): () => void {
  let start: Touch | null = null;
  let el: HTMLElement | null = null;
  let offset = 0;
  let position = 0;
  let samples: Sample[] = [];
  let cancelSlide: (() => void) | undefined;
  const horizontal = options.axis === "x";
  const direction = options.direction === "negative" ? -1 : 1;
  const along = (t: Touch) => direction * (horizontal ? t.clientX - start!.clientX : t.clientY - start!.clientY);
  const across = (t: Touch) => (horizontal ? t.clientY - start!.clientY : t.clientX - start!.clientX);
  const place = (target: HTMLElement, d: number, size = 0) => {
    const offset = direction * d;
    target.style.translate = horizontal ? `${offset}px 0` : `0 ${offset}px`;
    if (size > 0) {
      const progress = Math.max(0, Math.min(1, d / size));
      target.style.setProperty("--swipe-progress", progress.toFixed(3));
      options.onProgress?.(progress);
    }
  };
  const reset = (target: HTMLElement) => {
    target.style.removeProperty("translate");
    target.style.removeProperty("transition");
    target.style.removeProperty("will-change");
    target.style.removeProperty("--swipe-progress");
    target.removeAttribute("data-swiping");
    options.onProgress?.(0);
  };
  const stopTracking = () => {
    start = null;
    root.removeEventListener("touchend", onEnd);
    root.removeEventListener("touchcancel", onCancel);
  };
  const settle = (done: boolean, size: number, velocity: number) => {
    const target = el!;
    const remaining = done ? size - position : position;
    const speed = Math.max(0, done ? velocity : -velocity);
    const duration = Math.min(SLIDE_MS, Math.max(90, remaining / Math.max(1, speed)));
    const detach = () => {
      clearTimeout(timer);
      target.removeEventListener("transitionend", onTransition);
      cancelSlide = undefined;
      el = null;
    };
    const cleanup = () => {
      detach();
      reset(target);
    };
    const finish = () => {
      const complete = done && options.target() === target;
      if (!complete) {
        cleanup();
        return;
      }
      // Keep the target off-screen until the caller unmounts it; resetting translate first
      // lets WebKit paint one frame back at (0, 0) before React commits the close.
      detach();
      options.complete();
      if (target.isConnected && typeof requestAnimationFrame === "function") {
        let fallback = requestAnimationFrame(() => {
          fallback = requestAnimationFrame(() => {
            if (target.isConnected && !el) reset(target);
          });
        });
        cancelSlide = () => {
          cancelAnimationFrame(fallback);
          cancelSlide = undefined;
          reset(target);
        };
      }
    };
    const onTransition = (event: TransitionEvent) => {
      if (event.target === target && event.propertyName === "translate") finish();
    };
    const timer = setTimeout(finish, duration + 50);
    if (reducedMotion() || remaining <= 0) return finish();
    cancelSlide = cleanup;
    // Match the finger's release speed at the start of the curve and stop without overshooting.
    const ease = `cubic-bezier(0.33, ${Math.min(1, (0.33 * speed * duration) / remaining)}, 0.67, 1)`;
    target.style.transition = `translate ${duration}ms ${ease}`;
    place(target, done ? size : 0, size);
    target.addEventListener("transitionend", onTransition);
  };
  const onCancel = () => {
    stopTracking();
    if (el) settle(false, 0, 0);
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
      offset = direction * takeOverEntrance(el, horizontal);
      el.dataset.swiping = options.axis;
      el.style.willChange = "translate";
      el.style.transition = "none";
    }
    e.preventDefault();
    const now = performance.now();
    samples.push({ d, t: now });
    samples = samples.filter((s) => now - s.t < 100);
    position = Math.max(0, offset + d);
    const size = horizontal ? el.offsetWidth : el.offsetHeight;
    place(el, position, size);
  };
  const onEnd = (event: Event) => {
    const touch = (event as TouchEvent).changedTouches[0];
    if (!start || !touch || touch.identifier !== start.identifier) return onCancel();
    const d = along(touch);
    stopTracking();
    if (!el) return;
    const now = performance.now();
    const first = samples.find((s) => now - s.t < 100);
    const velocity = first && now > first.t ? (d - first.d) / (now - first.t) : 0;
    const size = horizontal ? el.offsetWidth : el.offsetHeight;
    settle(swipeCompletes(d, velocity, size), size, velocity);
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
