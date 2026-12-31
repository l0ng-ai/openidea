import { isDiscreteWheelEvent } from "@/platform/keymap";
import { reducedMotion } from "@/platform/motion";
import { usePlatform } from "@/platform/platformInfo";
import { scrollNow } from "./Scrollbar";

/** Time constant: a notch covers two thirds of its distance in this many milliseconds. */
const GLIDE_MS = 45;

/**
 * Animates mouse notches over `el` on Windows, where other panes scroll that way. The browser's own
 * animation can paint rows a virtual list has not mounted yet; `scrollNow` mounts them in each step.
 *
 * `anchor` is for content that corrects `scrollTop` as it measures itself: called before a step to
 * `top`, it returns a function giving how far such corrections have moved the content there since.
 */
export function smoothWheel(el: HTMLElement, anchor?: (top: number) => () => number) {
  let glide: { at: number; target: number; time: number } | null = null;
  let frame = 0;
  let shifted: (() => number) | undefined;
  // Anything else that scrolls (the thumb, the keyboard) takes over.
  const running = () => {
    if (!glide) return false;
    const by = el.scrollTop - glide.at;
    if (Math.abs(by) <= 1) return true;
    if (!shifted || !(Math.abs(shifted() - by) <= 1)) return false;
    glide.at += by;
    glide.target += by;
    shifted = anchor?.(glide.at);
    return true;
  };
  const step = (time: number) => {
    if (!glide || !running()) return void (glide = null);
    const rest = glide.target - glide.at;
    const done = Math.abs(rest) < 1;
    glide.at = done ? glide.target : glide.at + rest * (1 - Math.exp(Math.min(0, glide.time - time) / GLIDE_MS));
    glide.time = Math.max(glide.time, time);
    shifted = anchor?.(glide.at);
    scrollNow(el, glide.at);
    if (done) glide = null;
    else frame = requestAnimationFrame(step);
  };
  return {
    /** Whether it takes the vertical movement `dy` of `event`; the caller scrolls otherwise. */
    scroll(event: WheelEvent, dy: number): boolean {
      if (usePlatform.getState().os !== "windows" || reducedMotion()) return false;
      if (event.deltaX || !isDiscreteWheelEvent(event)) return false;
      const from = running() ? glide!.target : el.scrollTop;
      const target = Math.max(0, Math.min(from + dy, el.scrollHeight - el.clientHeight));
      if (Math.abs(target - el.scrollTop) < 1) return false;
      cancelAnimationFrame(frame);
      glide = { at: el.scrollTop, target, time: running() ? glide!.time : performance.now() };
      shifted = anchor?.(glide.at);
      frame = requestAnimationFrame(step);
      return true;
    },
    /** Whether `el` is where an animation still under way put it. */
    running,
    stop: () => {
      cancelAnimationFrame(frame);
      glide = null;
    },
  };
}
