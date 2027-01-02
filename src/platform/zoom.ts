import { commandsRunElsewhere } from "./choosePath";
import { hasMachineRoute } from "./tauriCore";

export const ZOOM_LIMITS = { min: 50, max: 300 } as const;
export const PHONE_ZOOM_LIMITS = { min: 80, max: 150 } as const;
export const PHONE_ZOOM_STEPS = [80, 90, 100, 110, 125, 150] as const;
export const PHONE_ZOOM_KEY = "openidea.phone.zoom.v1";
export const PHONE_ZOOM_EVENT = "openidea:phone-zoom";

/** The IDE zoom in percent that a settings value applies as. */
export function clampZoom(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 100;
  return Math.min(ZOOM_LIMITS.max, Math.max(ZOOM_LIMITS.min, Math.round(value)));
}

/** Mobile zoom is capped to keep phone layouts legible and above the tablet width threshold. */
export function clampPhoneZoom(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 100;
  return Math.min(PHONE_ZOOM_LIMITS.max, Math.max(PHONE_ZOOM_LIMITS.min, Math.round(value)));
}

/** Whether this window is a paired mobile client whose Zoom is stored per device, not on the host. */
export function isPhoneZoomClient(): boolean {
  return commandsRunElsewhere() || hasMachineRoute();
}

export function loadPhoneZoom(): number {
  try {
    const raw = localStorage.getItem(PHONE_ZOOM_KEY);
    if (raw === null) return 100;
    return clampPhoneZoom(Number(raw));
  } catch {
    return 100;
  }
}

export function savePhoneZoom(percent: number): number {
  const clamped = clampPhoneZoom(percent);
  try {
    if (clamped === 100) localStorage.removeItem(PHONE_ZOOM_KEY);
    else localStorage.setItem(PHONE_ZOOM_KEY, String(clamped));
  } catch {
    // Restricted storage keeps the zoom active for the current session.
  }
  return clamped;
}

/** The active CSS zoom factor on `root` (1 when unzoomed). */
export function cssZoomFactor(root: HTMLElement = document.documentElement): number {
  const value = Number.parseFloat(root.style.zoom);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

let lastAppliedPhoneZoom = 100;

/**
 * Applies a device-local mobile zoom via CSS `zoom` on both iOS and Android.
 * Tauri's `set_webview_zoom` is desktop-only, Android's `wry::zoom` is a no-op, and iOS
 * `WKWebView.setPageZoom` overflows/leaves a right gutter under `width=device-width, maximum-scale=1`.
 * CSS `zoom` keeps the layout full-width on both WebKit and Chromium while `--phone-zoom`
 * compensates safe-area insets and `viewport.ts` compensates viewport/keyboard heights.
 */
export function applyPhoneZoom(percent: number, root: HTMLElement = document.documentElement): number {
  const clamped = clampPhoneZoom(percent);
  const factor = clamped === 100 ? "" : String(clamped / 100);
  if (
    clamped === lastAppliedPhoneZoom &&
    root.style.zoom === factor &&
    root.style.getPropertyValue("--phone-zoom") === factor
  ) {
    return clamped;
  }
  lastAppliedPhoneZoom = clamped;
  if (clamped === 100) {
    root.style.removeProperty("zoom");
    root.style.removeProperty("--phone-zoom");
  } else {
    root.style.setProperty("zoom", factor);
    root.style.setProperty("--phone-zoom", factor);
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PHONE_ZOOM_EVENT));
  return clamped;
}

/** Resets cached phone-zoom tracking between unit tests. */
export function resetPhoneZoomForTests(): void {
  lastAppliedPhoneZoom = 100;
}
