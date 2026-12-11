/**
 * One-finger swipe that drags an element along with the finger and either slides it out
 * (completing the swipe) or springs it back, as iOS's back swipe and sheet dismissal do.
 */

/** Movement before a touch counts as a swipe or as something else (a scroll, a tap). */
const SLOP = 8;
const SLIDE_MS = 220;

/** Whether a swipe that moved `distance` px of an element `size` px long, at `velocity` px/ms, completes. */
export function swipeCompletes(distance: number, velocity: number, size: number): boolean {
  if (distance <= 0) return false;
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
  let start: { x: number; y: number } | null = null;
  let el: HTMLElement | null = null;
  let samples: Sample[] = [];
  const along = (t: Touch) => (options.axis === "x" ? t.clientX - start!.x : t.clientY - start!.y);
  const across = (t: Touch) => (options.axis === "x" ? t.clientY - start!.y : t.clientX - start!.x);
  const place = (target: HTMLElement, d: number) => {
    target.style.translate = options.axis === "x" ? `${d}px 0` : `0 ${d}px`;
  };
  const reset = (target: HTMLElement) => {
    target.style.removeProperty("translate");
    target.style.removeProperty("transition");
  };

  const onStart = (event: Event) => {
    const e = event as TouchEvent;
    start = null;
    if (el || e.touches.length !== 1) return;
    const touch = e.touches[0]!;
    if (!options.accept(touch, e)) return;
    start = { x: touch.clientX, y: touch.clientY };
    samples = [];
  };
  const onMove = (event: Event) => {
    const e = event as TouchEvent;
    const touch = e.touches[0];
    if (!start || !touch) return;
    const d = along(touch);
    if (!el) {
      if (Math.abs(d) < SLOP && Math.abs(across(touch)) < SLOP) return;
      // Only a move mostly in the swipe's direction is a swipe; anything else scrolls as usual.
      const target = d > 0 && d > Math.abs(across(touch)) * 1.2 ? options.target() : null;
      if (!target) {
        start = null;
        return;
      }
      el = target;
      el.style.transition = "none";
    }
    e.preventDefault();
    const now = performance.now();
    samples.push({ d, t: now });
    samples = samples.filter((s) => now - s.t < 100);
    place(el, Math.max(0, d));
  };
  const onEnd = (event: Event) => {
    const target = el;
    start = null;
    if (!target) return;
    const last = samples.at(-1);
    const first = samples[0];
    const d = Math.max(0, last?.d ?? 0);
    const velocity = last && first && last.t > first.t ? (last.d - first.d) / (last.t - first.t) : 0;
    const size = options.axis === "x" ? target.offsetWidth : target.offsetHeight;
    const done = event.type === "touchend" && swipeCompletes(d, velocity, size);
    target.style.transition = `translate ${SLIDE_MS}ms var(--ease)`;
    place(target, done ? size : 0);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      target.removeEventListener("transitionend", finish);
      el = null;
      if (!done) {
        reset(target);
        return;
      }
      options.complete();
      // Back in place once what replaces it has rendered.
      requestAnimationFrame(() => requestAnimationFrame(() => reset(target)));
    };
    target.addEventListener("transitionend", finish);
    // Reduced motion (no transition) or an element removed meanwhile.
    setTimeout(finish, SLIDE_MS + 50);
  };

  root.addEventListener("touchstart", onStart, { passive: true });
  root.addEventListener("touchmove", onMove, { passive: false });
  root.addEventListener("touchend", onEnd);
  root.addEventListener("touchcancel", onEnd);
  return () => {
    root.removeEventListener("touchstart", onStart);
    root.removeEventListener("touchmove", onMove);
    root.removeEventListener("touchend", onEnd);
    root.removeEventListener("touchcancel", onEnd);
    if (el) reset(el);
  };
}

/** Whether `target` or a parent of it below `within` is scrolled down from its top. */
export function scrolledFromTop(target: Element | null, within: Element): boolean {
  for (let node = target; node && node !== within; node = node.parentElement) {
    if (node.scrollTop > 0) return true;
  }
  return false;
}

/** iPhone and iPad, where the app gives the back swipe itself (Android's system does it). */
export function isIOSDevice(): boolean {
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}
