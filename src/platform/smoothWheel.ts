import { reducedMotion } from "./motion";
import { useProject } from "./project";
import { clampZoom } from "./zoom";

/**
 * Settings › Appearance › Smooth scrolling on macOS, for a mouse with a notched wheel.
 *
 * WKWebView moves the page by a whole notch at once and has no switch for it (WebKitGTK does), so
 * the page animates the notches. A script cannot tell a notch from a trackpad or Magic Mouse
 * scroll: `src-tauri/src/wheel_device.rs` reports which of them is in use. The blocking wheel
 * listener is only there while it is a notched wheel, so every other scroll stays WebKit's own.
 */
export const WHEEL_DEVICE_EVENT = "ide:wheel-device";

// WebKit's ScrollAnimationSmooth, which animates the wheel on Linux: 1000 px/s for at most 200 ms,
// ease-in-out for the first notch and ease-out for those that extend it.
const PIXELS_PER_MS = 1;
const MAX_DURATION_MS = 200;
const easeInOut = easing(0.42, 0.58);
const easeOut = easing(0, 0.58);

/** These scroll, or use the wheel, in ways the page cannot follow. */
const NATIVE = "iframe, select, textarea, .xterm, [data-wheel-scroll]";
const INTERRUPTS = ["pointerdown", "touchstart", "keydown"] as const;

type Axis = "x" | "y";

interface Run {
  el: HTMLElement;
  view: Window;
  axis: Axis;
  ease: (t: number) => number;
  /** Where the first notch found the scroller. */
  origin: number;
  from: number;
  /** Where the notches add up to; may lie past the end of the content. */
  target: number;
  position: number;
  startedAt: number;
  duration: number;
  /** The offset and content size this run left behind, to notice scrolls by anything else. */
  offset: number;
  size: number;
  frame: number;
}

const windows = new Set<Window>();
let enabled = false;
let notched = false;
let run: Run | null = null;

/** Handles the wheel in `target` (a window, or a detached tool window's) while a notched wheel is in use. */
export function installSmoothWheel(target: Window): () => void {
  const onDevice = (event: Event) => {
    notched = (event as CustomEvent<unknown>).detail === true;
    sync();
  };
  target.addEventListener(WHEEL_DEVICE_EVENT, onDevice);
  windows.add(target);
  sync();
  return () => {
    target.removeEventListener(WHEEL_DEVICE_EVENT, onDevice);
    target.removeEventListener("wheel", onWheel);
    windows.delete(target);
    if (run?.view === target) stop();
  };
}

export function setSmoothWheel(on: boolean): void {
  enabled = on;
  sync();
}

function sync() {
  const active = enabled && notched;
  if (!active) stop();
  for (const target of windows) {
    if (active) target.addEventListener("wheel", onWheel, { passive: false });
    else target.removeEventListener("wheel", onWheel);
  }
}

function onWheel(event: WheelEvent) {
  animateWheel(event);
}

/**
 * Scrolls a notch of the wheel smoothly and consumes the event; false leaves it to the caller or
 * the browser. A component that scrolls `scroller` from its own wheel listener asks this first.
 */
export function animateWheel(event: WheelEvent, scroller?: HTMLElement): boolean {
  if (!enabled || !notched || event.defaultPrevented || !event.cancelable) return false;
  if (event.ctrlKey || event.metaKey || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return false;
  // A notch turns one axis (macOS itself swaps them for Shift).
  if (!event.deltaX === !event.deltaY || reducedMotion()) return false;
  const axis: Axis = event.deltaY ? "y" : "x";
  // WebKit reports wheel deltas in window points, whatever the page zoom.
  const delta = (event.deltaY || event.deltaX) / (clampZoom(useProject.getState().settings?.appearance?.zoom) / 100);

  const path = event.composedPath();
  let live = run?.axis === axis && (run.el === scroller || path.includes(run.el)) && follow(run) ? run : null;
  if (live && !hasRoom(live.el, axis, delta)) live = null;
  const el = live?.el ?? (scroller ? (hasRoom(scroller, axis, delta) ? scroller : null) : pick(path, axis, delta));
  const view = el?.ownerDocument.defaultView;
  if (!el || !view) return false;

  event.preventDefault();
  if (!live && run) {
    put(run, clamp(run, run.target));
    stop();
  }
  const offset = offsetOf(el, axis);
  const next: Run = live ?? {
    el,
    view,
    axis,
    ease: easeInOut,
    origin: offset,
    from: offset,
    target: offset,
    position: offset,
    startedAt: 0,
    duration: 0,
    offset,
    size: sizeOf(el, axis),
    frame: 0,
  };
  if (live) next.ease = easeOut;
  next.from = next.position;
  next.target = clamp(next, next.target) + delta;
  next.duration = Math.min(MAX_DURATION_MS, Math.abs(clamp(next, next.target) - next.from) / PIXELS_PER_MS);
  next.startedAt = view.performance.now();
  if (!live) {
    run = next;
    for (const type of INTERRUPTS) view.addEventListener(type, stop, { capture: true, passive: true });
    next.frame = view.requestAnimationFrame(step);
  }
  return true;
}

function step(now: number) {
  if (!run || !follow(run)) return;
  const elapsed = Math.max(0, now - run.startedAt);
  const t = elapsed < run.duration ? elapsed / run.duration : 1;
  run.position = run.from + (clamp(run, run.target) - run.from) * run.ease(t);
  put(run, run.position);
  // A scroll listener may have ended it.
  if (!run) return;
  if (t < 1) run.frame = run.view.requestAnimationFrame(step);
  else stop();
}

function stop() {
  if (!run) return;
  const { view, frame } = run;
  run = null;
  view.cancelAnimationFrame(frame);
  for (const type of INTERRUPTS) view.removeEventListener(type, stop, { capture: true });
}

/** Accounts for a scroll by anything else since the last frame; false when that ended the run. */
function follow(r: Run): boolean {
  if (!r.el.isConnected) {
    stop();
    return false;
  }
  const offset = offsetOf(r.el, r.axis);
  const size = sizeOf(r.el, r.axis);
  const moved = offset - r.offset;
  const grown = size - r.size;
  r.size = size;
  if (Math.abs(moved) < 1) return true;
  // Rows above the view took their real height, and their list kept the same text in view.
  if (Math.abs(moved - grown) <= 1) {
    r.origin += moved;
    r.from += moved;
    r.target += moved;
    r.position += moved;
    r.offset = offset;
    return true;
  }
  stop();
  // Output that follows its end pulled the first pixels of an upward scroll back: leave the end in
  // one step, as an unanimated notch would.
  if (r.target < r.origin && maxOf(r.el, r.axis) - offset <= 1) put(r, offset - (r.origin - r.target));
  return false;
}

function put(r: Run, position: number) {
  r.el[r.axis === "y" ? "scrollTop" : "scrollLeft"] = Math.round(position);
  const before = r.offset;
  r.offset = offsetOf(r.el, r.axis);
  // Like `scrollNow` of the IDE's scrollbars: the browser reports a script's scroll a frame later,
  // when virtual rows would show late and a synchronized pane would lag behind.
  if (r.offset !== before) r.el.dispatchEvent(new Event("scroll"));
}

/** The element the browser would scroll: the nearest one with room, unless one on the way keeps the wheel. */
function pick(path: EventTarget[], axis: Axis, delta: number): HTMLElement | null {
  // An absolutely positioned element doesn't scroll with the static ones around it.
  let detached = false;
  for (const target of path) {
    // Not `instanceof`: a detached tool window has its own classes.
    const el = target as HTMLElement;
    if (el.nodeType !== Node.ELEMENT_NODE) continue;
    if (el === el.ownerDocument.body || el.matches(NATIVE)) return null;
    const style = getComputedStyle(el);
    if (!detached || style.position !== "static") {
      detached = false;
      if (/^(auto|scroll|overlay)$/.test(axis === "y" ? style.overflowY : style.overflowX)) {
        const custom = (value: string | undefined, usual: string) => !!value && value !== usual;
        if (hasRoom(el, axis, delta))
          return custom(style.scrollSnapType, "none") || (axis === "x" && style.direction === "rtl") ? null : el;
        if (custom(axis === "y" ? style.overscrollBehaviorY : style.overscrollBehaviorX, "auto")) return null;
      }
    }
    if (style.position === "fixed") return null;
    if (style.position === "absolute") detached = true;
  }
  return null;
}

const offsetOf = (el: HTMLElement, axis: Axis) => (axis === "y" ? el.scrollTop : el.scrollLeft);
const sizeOf = (el: HTMLElement, axis: Axis) => (axis === "y" ? el.scrollHeight : el.scrollWidth);
const maxOf = (el: HTMLElement, axis: Axis) => sizeOf(el, axis) - (axis === "y" ? el.clientHeight : el.clientWidth);
const clamp = (r: Run, offset: number) => Math.max(0, Math.min(maxOf(r.el, r.axis), offset));

function hasRoom(el: HTMLElement, axis: Axis, delta: number): boolean {
  const offset = offsetOf(el, axis);
  return (delta < 0 ? offset : maxOf(el, axis) - offset) >= 1;
}

/** `cubic-bezier(x1, 0, x2, 1)`. */
function easing(x1: number, x2: number): (t: number) => number {
  return (t) => {
    if (t >= 1) return 1;
    let low = 0;
    let high = 1;
    for (let i = 0; i < 12; i++) {
      const s = (low + high) / 2;
      const x = 3 * x1 * s * (1 - s) ** 2 + 3 * x2 * s * s * (1 - s) + s ** 3;
      if (x < t) low = s;
      else high = s;
    }
    const s = (low + high) / 2;
    return s * s * (3 - 2 * s);
  };
}
