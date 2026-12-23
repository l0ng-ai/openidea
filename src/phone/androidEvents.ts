import { invokeRuntime } from "@/platform/tauriCore";
import { reducedMotion } from "@/platform/motion";

export interface AndroidNetworkChangeDetail {
  online: boolean;
  changed: boolean;
}

export interface AndroidBackProgressDetail {
  progress: number;
  edge: number;
}

/**
 * Bridges native Android ConnectivityManager network transitions into Rust's iroh endpoint
 * (`phone_network_changed`) so Wi-Fi <-> 5G handoffs rebind sockets immediately instead of
 * waiting for QUIC idle timeout.
 */
export function installAndroidNetworkBridge(): () => void {
  const onChange = (event: Event) => {
    const detail = (event as CustomEvent<AndroidNetworkChangeDetail>).detail;
    if (!detail) return;
    if (detail.changed) {
      void invokeRuntime("phone_network_changed").catch(() => {});
    }
  };
  window.addEventListener("openidea:network-change", onChange);
  return () => window.removeEventListener("openidea:network-change", onChange);
}

/**
 * Drives 1:1 visual feedback for Android 14+ predictive back gestures (`handleOnBackProgressed`),
 * sliding the top surface with the finger and exposing `--swipe-progress` for underlying parallax.
 */
export function installAndroidPredictiveBack(options: {
  canGoBack: () => boolean;
  target: () => HTMLElement | null;
  onProgress?: (progress: number) => void;
}): () => void {
  let activeEl: HTMLElement | null = null;
  let cancelTimer: number | undefined;

  const clear = (el: HTMLElement) => {
    el.style.removeProperty("translate");
    el.style.removeProperty("transition");
    el.style.removeProperty("will-change");
    el.style.removeProperty("--swipe-progress");
    el.removeAttribute("data-swiping");
  };

  const resetImmediate = () => {
    window.clearTimeout(cancelTimer);
    cancelTimer = undefined;
    if (activeEl) {
      clear(activeEl);
      activeEl = null;
    }
    options.onProgress?.(0);
  };

  const onProgress = (event: Event) => {
    if (reducedMotion() || !options.canGoBack()) {
      resetImmediate();
      return;
    }
    const detail = (event as CustomEvent<AndroidBackProgressDetail>).detail;
    if (!detail) return;
    const progress = Math.max(0, Math.min(1, detail.progress));
    if (!activeEl) {
      activeEl = options.target();
      if (!activeEl) return;
      window.clearTimeout(cancelTimer);
      activeEl.dataset.swiping = "x";
      activeEl.style.willChange = "translate";
      activeEl.style.transition = "none";
    }
    // Predictive back previews travel up to ~40% of the surface width (matching Android's curve)
    // and direction follows the edge the user swiped from (0 = left edge -> slide right, 1 = right -> slide left).
    const dir = detail.edge === 1 ? -1 : 1;
    const width = activeEl.offsetWidth || window.innerWidth || 360;
    const shift = Math.round(dir * progress * width * 0.4);
    activeEl.style.translate = `${shift}px 0`;
    activeEl.style.setProperty("--swipe-progress", progress.toFixed(3));
    options.onProgress?.(progress);
  };

  const onCancel = () => {
    if (!activeEl) return;
    const el = activeEl;
    activeEl = null;
    options.onProgress?.(0);
    if (reducedMotion()) {
      clear(el);
      return;
    }
    el.style.transition = "translate 180ms cubic-bezier(0.22, 1, 0.36, 1)";
    el.style.translate = "0px 0";
    el.style.setProperty("--swipe-progress", "0");
    window.clearTimeout(cancelTimer);
    cancelTimer = window.setTimeout(() => clear(el), 200);
  };

  const onCommit = () => {
    resetImmediate();
  };

  window.addEventListener("openidea:android-back-progress", onProgress);
  window.addEventListener("openidea:android-back-cancel", onCancel);
  window.addEventListener("openidea:android-back", onCommit, { capture: true });
  return () => {
    window.removeEventListener("openidea:android-back-progress", onProgress);
    window.removeEventListener("openidea:android-back-cancel", onCancel);
    window.removeEventListener("openidea:android-back", onCommit, { capture: true });
    resetImmediate();
  };
}
