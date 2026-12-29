import { isDiscreteWheelEvent } from "@/platform/keymap";
import { reducedMotion } from "@/platform/motion";
import { usePlatform } from "@/platform/platformInfo";
import { scrollNow } from "./Scrollbar";

/** Time constant: a notch covers two thirds of its distance in this many milliseconds. */
const GLIDE_MS = 45;

/**
 * Animates mouse notches over `el` on Windows, where other panes scroll that way. The browser's own
 * animation can paint rows a virtual list has not mounted yet; `scrollNow` mounts them in each step.
 */
export function smoothWheel(el: HTMLElement) {
  let glide: { at: number; target: number; time: number } | null = null;
  let frame = 0;
  // Anything else that scrolls (the thumb, the keyboard) takes over.
  const running = () => glide !== null && Math.abs(el.scrollTop - glide.at) <= 1;
  const step = (time: number) => {
    if (!glide || !running()) return void (glide = null);
    const rest = glide.target - glide.at;
    const done = Math.abs(rest) < 1;
    glide.at = done ? glide.target : glide.at + rest * (1 - Math.exp(Math.min(0, glide.time - time) / GLIDE_MS));
    glide.time = Math.max(glide.time, time);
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
      frame = requestAnimationFrame(step);
      return true;
    },
    stop: () => cancelAnimationFrame(frame),
  };
}
