import { highlightIntoCurrent } from "@/editor/lsp/markdown";
import { MERMAID_SELECTOR } from "./mermaid";

const PREFETCH_PX = 600;

/** Highlights only visible/nearby code, one block per task; copy controls stay independent. */
export function startPreviewHighlight(
  root: HTMLElement,
  completed: WeakSet<HTMLElement> = new WeakSet(),
): { dispose(): void } {
  const codes = [...root.querySelectorAll<HTMLElement>("pre > code")].filter(
    (code) => !completed.has(code) && !code.closest(MERMAID_SELECTOR),
  );
  const inRange = new Set<HTMLElement>();
  const pending = new Set<HTMLElement>();
  let live = true;
  let active: { code: HTMLElement; cancelled: boolean } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let measureTimer: ReturnType<typeof setTimeout> | undefined;
  let observer: IntersectionObserver | undefined;
  let resize: ResizeObserver | undefined;
  const win = root.ownerDocument.defaultView;

  const nearby = (rect: DOMRectReadOnly, viewport: DOMRectReadOnly) =>
    viewport.height > 0 &&
    viewport.width > 0 &&
    rect.height > 0 &&
    rect.width > 0 &&
    rect.bottom >= viewport.top - PREFETCH_PX &&
    rect.top <= viewport.bottom + PREFETCH_PX;

  const schedule = () => {
    if (!live || active || timer !== undefined || !pending.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, 0);
  };

  const setInRange = (code: HTMLElement, visible: boolean) => {
    if (!live || completed.has(code)) return;
    if (visible) {
      inRange.add(code);
      if (active?.code !== code || active.cancelled) pending.add(code);
    } else {
      inRange.delete(code);
      pending.delete(code);
      if (active?.code === code) active.cancelled = true;
    }
  };

  const closest = () => {
    const viewport = root.getBoundingClientRect();
    let selected: HTMLElement | undefined;
    let nearest = Infinity;
    for (const code of pending) {
      const rect = code.getBoundingClientRect();
      if (!root.contains(code) || !nearby(rect, viewport)) {
        pending.delete(code);
        inRange.delete(code);
        continue;
      }
      const distance = Math.max(0, viewport.top - rect.bottom, rect.top - viewport.bottom);
      if (distance < nearest) {
        nearest = distance;
        selected = code;
      }
    }
    return selected;
  };

  async function run() {
    if (!live || active) return;
    const code = closest();
    if (!code) return;
    pending.delete(code);
    const job = { code, cancelled: false };
    active = job;
    const source = (code.textContent ?? "").replace(/\n+$/, "");
    const languageOf = () =>
      [...code.classList].find((name) => name.startsWith("language-"))?.slice("language-".length) ?? null;
    const language = languageOf();
    const current = () =>
      live &&
      !job.cancelled &&
      inRange.has(code) &&
      root.contains(code) &&
      languageOf() === language &&
      (code.textContent ?? "").replace(/\n+$/, "") === source;
    try {
      if (!current()) return;
      if (code.textContent !== source) code.textContent = source;
      const success = language ? await highlightIntoCurrent(code, source, language, current) : true;
      if (success && current()) {
        completed.add(code);
        inRange.delete(code);
        pending.delete(code);
        observer?.unobserve(code);
      }
    } catch {
      // A failed grammar leaves plain source readable and can be retried on re-entry.
    } finally {
      active = null;
      schedule();
    }
  }

  const measure = () => {
    if (!live) return;
    const viewport = root.getBoundingClientRect();
    for (const code of codes) {
      if (completed.has(code)) continue;
      setInRange(code, root.contains(code) && nearby(code.getBoundingClientRect(), viewport));
    }
    schedule();
  };
  const scheduleMeasure = () => {
    if (!live || measureTimer !== undefined) return;
    measureTimer = setTimeout(() => {
      measureTimer = undefined;
      measure();
    }, 0);
  };

  if (typeof IntersectionObserver !== "undefined") {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setInRange(entry.target as HTMLElement, entry.isIntersecting);
        schedule();
      },
      { root, rootMargin: `${PREFETCH_PX}px 0px` },
    );
    for (const code of codes) observer.observe(code);
  } else {
    root.addEventListener("scroll", scheduleMeasure, { passive: true });
    win?.addEventListener("resize", scheduleMeasure);
    if (typeof ResizeObserver !== "undefined") {
      resize = new ResizeObserver(scheduleMeasure);
      resize.observe(root);
    }
    scheduleMeasure();
  }

  return {
    dispose() {
      if (!live) return;
      live = false;
      if (active) active.cancelled = true;
      clearTimeout(timer);
      clearTimeout(measureTimer);
      observer?.disconnect();
      resize?.disconnect();
      root.removeEventListener("scroll", scheduleMeasure);
      win?.removeEventListener("resize", scheduleMeasure);
      pending.clear();
      inRange.clear();
    },
  };
}
