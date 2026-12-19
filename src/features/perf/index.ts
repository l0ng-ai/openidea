/** Memory indicator, "Clear caches" and the dev performance overlay. */
import { registerActions } from "@/platform/actions";
import { registerOverlay, registerStatusItem } from "@/workbench/contributions";
import { perfActions } from "./actions";
import { MEMORY_WIDGET, MemoryStatus } from "./MemoryStatus";
import { PerfOverlay } from "./PerfOverlay";
import { clearCaches } from "./store";

/** Reclaim detached views and idle backend caches after the window sits in the background. */
const BACKGROUND_IDLE_TRIM_MS = 2 * 60 * 1000;

export function installBackgroundMemoryTrim(delayMs = BACKGROUND_IDLE_TRIM_MS): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let trimmedWhileAway = false;
  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const schedule = () => {
    if (trimmedWhileAway || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (document.visibilityState === "visible" && document.hasFocus()) return;
      trimmedWhileAway = true;
      void clearCaches().catch(() => {});
    }, delayMs);
  };
  const onFocus = () => {
    trimmedWhileAway = false;
    cancel();
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") schedule();
    else if (document.hasFocus()) onFocus();
  };
  window.addEventListener("blur", schedule);
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    cancel();
    window.removeEventListener("blur", schedule);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

export function activate(): () => void {
  const disposers = [
    registerActions(perfActions()),
    // Far right and hidden by default, like IDEA's memory indicator.
    registerStatusItem({ ...MEMORY_WIDGET, align: "right", priority: 100, component: MemoryStatus }),
    registerOverlay({ id: "perf.overlay", component: PerfOverlay }),
    installBackgroundMemoryTrim(),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
