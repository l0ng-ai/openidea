import { reducedMotion } from "@/platform/motion";
import { useLiveMarkdown } from "./live";

/**
 * Keep one follower per split: the pane the user scrolled last leads and the other one follows.
 * A new editor position retargets the frame already in flight.
 */
export function followMarkdownSource(
  path: string,
  root: HTMLElement,
  offsetForLine: (line: number) => number,
  lineAtOffset: (offset: number) => number,
  scrollSource: (line: number, atEnd: boolean) => void,
) {
  let frame = 0;
  let lastTime = 0;
  let position = root.scrollTop;
  let applied = position;
  let paused = false;
  let navigated = false;
  let settled = 0;
  /** Where the reader left the preview, once they turned to it; null while the editor leads. */
  let reading: { line: number; within: number } | null = null;
  const needsSettle = () => !!root.querySelector(":scope > [data-preview-blocks] > [data-preview-contained]");
  const target = () => {
    const state = useLiveMarkdown.getState()[path];
    const max = Math.max(0, root.scrollHeight - root.clientHeight);
    if (reading) return Math.min(max, Math.max(0, offsetForLine(reading.line) + reading.within));
    return state?.sourceAtEnd ? max : Math.min(max, Math.max(0, offsetForLine(state?.topLine ?? 0)));
  };
  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    settled = 0;
  };
  const read = () => {
    stop();
    const line = lineAtOffset(root.scrollTop);
    reading = { line, within: root.scrollTop - offsetForLine(line) };
    return line;
  };
  const onScroll = () => {
    // Without a gesture in the preview, or at the offset written here, it isn't the reader's scroll.
    if (paused || !reading || Math.abs(root.scrollTop - applied) < 1) return;
    applied = root.scrollTop;
    scrollSource(read(), root.scrollHeight - root.clientHeight - root.scrollTop <= 1);
  };
  const settle = () => {
    frame = 0;
    if (paused || Math.abs(root.scrollTop - applied) > 1) return;
    root.scrollTop = target();
    applied = root.scrollTop;
    if (++settled < 3) frame = requestAnimationFrame(settle);
  };
  const align = () => {
    if (paused) return;
    stop();
    root.scrollTop = target();
    applied = root.scrollTop;
    if (needsSettle()) frame = requestAnimationFrame(settle);
  };
  const step = (time: number) => {
    frame = 0;
    if (Math.abs(root.scrollTop - applied) > 1) return;
    const destination = target();
    const elapsed = Math.max(0, Math.min(time - lastTime, 100));
    lastTime = time;
    position += (destination - position) * -Math.expm1(-elapsed / 40);
    if (Math.abs(position - destination) < 0.5 || reducedMotion()) {
      root.scrollTop = destination;
      applied = root.scrollTop;
      // Near-target blocks can replace estimates after this scroll was written.
      if (needsSettle()) frame = requestAnimationFrame(settle);
      return;
    }
    root.scrollTop = position;
    applied = root.scrollTop;
    frame = requestAnimationFrame(step);
  };
  const off = useLiveMarkdown.subscribe((next, prev) => {
    const a = next[path],
      b = prev[path];
    if (paused) {
      if (a?.caretSeq !== b?.caretSeq) {
        navigated = true;
        reading = null;
      }
      return;
    }
    if (!a) return;
    const navChanged = (a.navSeq ?? 0) !== (b?.navSeq ?? 0);
    const scrollChanged =
      !a.scrollFromPreview &&
      (a.topLine !== b?.topLine || a.scrollSeq !== b?.scrollSeq || a.sourceAtEnd !== b?.sourceAtEnd);
    if (!navChanged && !scrollChanged) return;
    reading = null;
    if (reducedMotion()) return align();
    if (frame) return;
    applied = position = root.scrollTop;
    lastTime = performance.now();
    frame = requestAnimationFrame(step);
  });
  // The preview's scrollbar and find bar are beside `root`.
  const surface = root.parentElement?.parentElement ?? root;
  const gestures = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
  for (const gesture of gestures) surface.addEventListener(gesture, read, { capture: true, passive: true });
  root.addEventListener("scroll", onScroll, { passive: true });
  return {
    align,
    pause() {
      paused = true;
      stop();
    },
    resume() {
      paused = false;
      if (navigated) {
        navigated = false;
        align();
      }
    },
    dispose() {
      stop();
      off();
      for (const gesture of gestures) surface.removeEventListener(gesture, read, true);
      root.removeEventListener("scroll", onScroll);
    },
  };
}
