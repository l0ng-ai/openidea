const reveals = new WeakMap<HTMLElement, () => void>();
const INTERRUPT_EVENTS = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
const MAX_FRAMES = 8;
const RESTORED_FRAMES = 2;

/** Refine an explicit navigation after nearby skipped blocks acquire their real heights. */
export function stabilizePreviewTarget(
  root: HTMLElement,
  target: HTMLElement,
  onScroll: () => void,
  resolveScrollTop?: () => number,
): () => void {
  reveals.get(root)?.();
  const block = target.closest<HTMLElement>("[data-preview-contained]");
  if (!block || !root.contains(block) || !root.contains(target) || !root.isConnected) return () => {};

  const value = block.style.getPropertyValue("content-visibility");
  const priority = block.style.getPropertyPriority("content-visibility");
  let stopped = false;
  let frame: number | null = null;
  let frames = 0;
  let stable = 0;
  let restored = false;
  let restoredFrames = 0;
  let observer: MutationObserver | null = null;
  const attached = () => root.isConnected && root.contains(target);
  const restoreVisibility = () => {
    if (value) block.style.setProperty("content-visibility", value, priority);
    else block.style.removeProperty("content-visibility");
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    observer?.disconnect();
    for (const type of INTERRUPT_EVENTS) root.removeEventListener(type, stop, true);
    restoreVisibility();
    if (reveals.get(root) === stop) reveals.delete(root);
  };
  const schedule = () => {
    // Some tests execute RAF immediately; never retain an already-completed frame.
    let immediate = false;
    const next = requestAnimationFrame(() => {
      immediate = true;
      frame = null;
      step();
    });
    if (!immediate && !stopped) frame = next;
  };
  const step = () => {
    if (stopped) return;
    if (!attached()) {
      stop();
      return;
    }
    frames++;
    if (restored) restoredFrames++;
    let clamped = false;
    const offset = resolveScrollTop
      ? resolveScrollTop() - root.scrollTop
      : target.getBoundingClientRect().top - root.getBoundingClientRect().top;
    if (Math.abs(offset) < 1) {
      stable++;
    } else {
      stable = 0;
      const previous = root.scrollTop;
      const max = Math.max(0, root.scrollHeight - root.clientHeight);
      const next = Math.max(0, Math.min(max, previous + offset));
      if (Math.abs(next - previous) < 1) {
        clamped = true;
      } else {
        root.scrollTop = next;
        onScroll();
      }
    }
    if (stopped) return;
    // Restoring auto can settle neighbouring skipped heights a frame later.
    // Reserve observation frames after restoration, even if visible never settles.
    if (!restored && (stable >= 2 || clamped || frames >= MAX_FRAMES - RESTORED_FRAMES)) {
      restoreVisibility();
      restored = true;
      stable = 0;
    }
    if ((restoredFrames >= RESTORED_FRAMES && (stable >= 2 || clamped)) || frames >= MAX_FRAMES || !attached()) stop();
    else schedule();
  };

  reveals.set(root, stop);
  block.style.setProperty("content-visibility", "visible", "important");
  for (const type of INTERRUPT_EVENTS) root.addEventListener(type, stop, { capture: true, passive: true });
  if (typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => {
      if (!attached()) stop();
    });
    observer.observe(root.ownerDocument, { childList: true, subtree: true });
  }
  // This is only called for an explicit reveal, never from ordinary scrolling.
  target.getBoundingClientRect();
  schedule();
  return stop;
}
