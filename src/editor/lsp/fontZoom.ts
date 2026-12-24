import { useEffect, type RefObject } from "react";
import { create } from "zustand";
import { installSurfaceWheelZoom } from "@/platform/surfaceWheelZoom";
import { registerFontZoomSurface } from "@/workbench/contributions";

export const DOCUMENTATION_FONT_ZOOM_KEY = "openidea.lsp.documentationFontZoom";
const MIN_FONT_ZOOM = -6;
const MAX_FONT_ZOOM = 36;

function clampFontZoom(value: number): number {
  return Math.max(MIN_FONT_ZOOM, Math.min(MAX_FONT_ZOOM, Math.round(value)));
}

function loadFontZoom(): number {
  try {
    const raw = globalThis.localStorage?.getItem(DOCUMENTATION_FONT_ZOOM_KEY);
    if (raw == null) return 0;
    const value = Number(raw);
    return Number.isFinite(value) ? clampFontZoom(value) : 0;
  } catch {
    return 0;
  }
}

function persistFontZoom(zoom: number): void {
  try {
    if (zoom === 0) globalThis.localStorage?.removeItem(DOCUMENTATION_FONT_ZOOM_KEY);
    else globalThis.localStorage?.setItem(DOCUMENTATION_FONT_ZOOM_KEY, String(zoom));
  } catch {
    // The live views still share zoom when storage is unavailable.
  }
}

export const useDocumentationFontZoom = create<{ zoom: number }>(() => ({ zoom: loadFontZoom() }));

export function stepDocumentationFontZoom(delta: number): void {
  if (!Number.isFinite(delta)) return;
  const current = useDocumentationFontZoom.getState().zoom;
  const next = delta === 0 ? 0 : clampFontZoom(current + delta);
  if (next === current) return;
  persistFontZoom(next);
  useDocumentationFontZoom.setState({ zoom: next });
}

export function useDocumentationFontZoomSurface(ref: RefObject<HTMLElement | null>): number {
  const zoom = useDocumentationFontZoom((s) => s.zoom);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const releaseWheel = installSurfaceWheelZoom(el, stepDocumentationFontZoom);
    const release = registerFontZoomSurface(el, stepDocumentationFontZoom);
    return () => {
      releaseWheel();
      release();
    };
  }, [ref]);
  return zoom;
}
