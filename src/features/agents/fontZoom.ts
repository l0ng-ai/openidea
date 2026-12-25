import { useCallback, useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { create } from "zustand";
import { editorPrefs } from "@/platform/editorSettings";
import { monoFontFamily, uiFontFamily } from "@/platform/fonts";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { registerFontZoomSurface, useEditorTabId, usePaneShown } from "@/workbench/contributions";
import { wheelZoomStep } from "@/platform/wheelZoom";
import { useAgentSettings } from "@/platform/agentSettings";

const MIN_FONT_ZOOM = -6;
const MAX_FONT_ZOOM = 36;
const DEFAULT_UI_FONT_SIZE = 13;
/** Matches `--fs-input-large` in `tokens.css`, the phone conversation body floor. */
const PHONE_CHAT_MIN_FONT_SIZE = 15;

export const useAgentFontZoom = create<{ bySurface: Record<string, number> }>(() => ({ bySurface: {} }));

export function agentSurfaceZoomKey(fallbackKey: string, docked: boolean, tabId: string | null): string {
  if (docked) return `docked:${fallbackKey}`;
  return tabId ? `tab:${tabId}` : fallbackKey;
}

/** Steps one Agent chat surface's font zoom by `delta` px (-6..36), or resets it when `delta === 0`. */
export function stepAgentSurfaceFontZoom(surfaceKey: string, delta: number): void {
  useAgentFontZoom.setState((s) => {
    const current = s.bySurface[surfaceKey] ?? 0;
    const next = delta === 0 ? 0 : Math.max(MIN_FONT_ZOOM, Math.min(MAX_FONT_ZOOM, current + delta));
    if (next === current) return s;
    if (next === 0) {
      const { [surfaceKey]: _, ...rest } = s.bySurface;
      return { bySurface: rest };
    }
    return { bySurface: { ...s.bySurface, [surfaceKey]: next } };
  });
}

export function clearAgentTabFontZoom(tabId: string): void {
  stepAgentSurfaceFontZoom(`tab:${tabId}`, 0);
}

export function clearAgentTaskFontZoom(taskKey: string): void {
  useAgentFontZoom.setState((s) => {
    const dockedKey = `docked:${taskKey}`;
    if (!(taskKey in s.bySurface) && !(dockedKey in s.bySurface)) return s;
    const { [taskKey]: _a, [dockedKey]: _b, ...rest } = s.bySurface;
    return { bySurface: rest };
  });
}

export function resetAllAgentFontZoom(): void {
  useAgentFontZoom.setState({ bySurface: {} });
}

function uiFontSizeOf(settings: unknown): number {
  if (!settings || typeof settings !== "object") return DEFAULT_UI_FONT_SIZE;
  const a = (
    settings as {
      appearance?: { useCustomFont?: unknown; uiFontSize?: unknown };
    }
  ).appearance;
  return a?.useCustomFont && typeof a.uiFontSize === "number" && a.uiFontSize > 0 ? a.uiFontSize : DEFAULT_UI_FONT_SIZE;
}

/** Only the Agent surface zoomed most recently shows the transient size indicator. */
let activeAgentFontZoomIndicator: { key: object; dismiss: () => void } | null = null;

function showAgentFontZoomIndicator(key: object, dismiss: () => void) {
  if (activeAgentFontZoomIndicator && activeAgentFontZoomIndicator.key !== key) {
    activeAgentFontZoomIndicator.dismiss();
  }
  activeAgentFontZoomIndicator = { key, dismiss };
}

function forgetAgentFontZoomIndicator(key: object) {
  if (activeAgentFontZoomIndicator?.key === key) activeAgentFontZoomIndicator = null;
}

export interface AgentFontZoomIndicatorState {
  /** Effective font size in px at the current zoom. */
  size: number;
  /** Font zoom offset in px; Reset is disabled while 0. */
  offset: number;
  reset: () => void;
  escape: () => void;
  dismiss: () => void;
}

/**
 * Wires per-tab keyboard font zoom (`editor.increaseFontSize` / `decreaseFontSize` / `resetFontSize`)
 * and `⌘/Ctrl+wheel` (when `editor.general.wheelZoom` is on) to an Agent chat surface.
 */
export function useAgentFontZoomSurface(
  ref: RefObject<HTMLElement | null>,
  fallbackKey: string,
  docked: boolean,
  enabled = true,
): { fontZoom: number; zoomStyle: CSSProperties; customChat: boolean; indicator: AgentFontZoomIndicatorState | null } {
  const shown = usePaneShown();
  const tabId = useEditorTabId();
  const surfaceKey = agentSurfaceZoomKey(fallbackKey, docked, tabId);
  const active = enabled && shown;
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const fontZoom = useAgentFontZoom((s) => s.bySurface[surfaceKey] ?? 0);
  const uiBaseSize = useProject((s) => uiFontSizeOf(s.settings));
  const agents = useAgentSettings();
  // Desktop Agents › Chat font overrides are sized for desktop monitors; phones keep
  // their mobile type scale and scale per-device via Appearance › Zoom.
  const customChat = !phone && !agents.chatUseUiFont;
  const customCode = !phone && !agents.codeUseDefaultFont;
  const baseSize = phone
    ? Math.max(uiBaseSize, PHONE_CHAT_MIN_FONT_SIZE)
    : customChat
      ? agents.chatFontSize
      : uiBaseSize;

  const [indicatorShown, setIndicatorShown] = useState(false);
  const indicatorKey = useRef({});
  const lastFocused = useRef<HTMLElement | null>(null);
  const dismissIndicator = useCallback(() => {
    setIndicatorShown(false);
    forgetAgentFontZoomIndicator(indicatorKey.current);
  }, []);

  const stepSurface = useCallback(
    (delta: number) => {
      const before = useAgentFontZoom.getState().bySurface[surfaceKey] ?? 0;
      stepAgentSurfaceFontZoom(surfaceKey, delta);
      const after = useAgentFontZoom.getState().bySurface[surfaceKey] ?? 0;
      if (delta === 0) {
        dismissIndicator();
        return;
      }
      if (after === before) return;
      const focused = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
      if (focused && focused !== document.body && ref.current?.contains(focused)) lastFocused.current = focused;
      showAgentFontZoomIndicator(indicatorKey.current, dismissIndicator);
      setIndicatorShown(true);
    },
    [surfaceKey, dismissIndicator, ref],
  );

  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (!editorPrefs().general.wheelZoom) return;
      const zoom = wheelZoomStep(e);
      if (zoom === null) return;
      e.preventDefault();
      e.stopPropagation();
      if (zoom) stepSurface(zoom);
    };
    el.addEventListener("wheel", onWheel, { capture: true, passive: false });
    const release = registerFontZoomSurface(el, stepSurface, { isolated: true });
    return () => {
      el.removeEventListener("wheel", onWheel, { capture: true });
      release();
    };
  }, [ref, active, stepSurface]);

  useEffect(() => {
    return () => dismissIndicator();
  }, [active, surfaceKey, dismissIndicator]);

  const restoreFocus = useCallback(() => {
    const focused = lastFocused.current;
    if (focused && focused.isConnected && ref.current?.contains(focused)) focused.focus({ preventScroll: true });
  }, [ref]);

  const zoomScale = Number((Math.max(4, baseSize + fontZoom) / baseSize).toFixed(4));
  const zoomStyle = {
    "--agent-font-zoom": `${fontZoom}px`,
    "--markdown-zoom-scale": String(zoomScale),
    ...(customChat
      ? {
          "--agent-font-ui": `${uiFontFamily(agents.chatFontFamily, agents.chatFontFallback)}, var(--font-icons)`,
          "--agent-fs-ui": `calc(${agents.chatFontSize}px + var(--agent-font-zoom, 0px))`,
          "--agent-fs-small": `calc(${agents.chatFontSize - 1}px + var(--agent-font-zoom, 0px))`,
          // The surface's own interface tokens follow the chosen chat size too, so the main
          // Appearance font size cannot override labels and controls inside the Agent window.
          "--fs-ui": `${agents.chatFontSize}px`,
          "--fs-small": `${agents.chatFontSize - 1}px`,
          "--fs-tiny": `${agents.chatFontSize - 2}px`,
          // Fixed composer chrome (toolbar pickers, attachments, and project/branch bar) stays on
          // the IDE interface font scale so it fits compact controls and matches portaled popups.
          "--agent-ui-fs": `${uiBaseSize}px`,
          "--agent-ui-fs-small": `${uiBaseSize - 1}px`,
          "--agent-ui-fs-tiny": `${uiBaseSize - 2}px`,
        }
      : {}),
    ...(customCode
      ? {
          "--agent-font-code": monoFontFamily(agents.codeFontFamily, agents.codeFontFallback, "var(--font-mono)"),
          "--agent-fs-code": `calc(${agents.codeFontSize}px + var(--agent-font-zoom, 0px))`,
          // Fenced code blocks follow the chosen code size.
          "--agent-fs-code-chosen": "var(--agent-fs-code)",
          // Code tokens inside the Agent surface use the chosen code size, independent of
          // the main editor and interface font sizes.
          "--fs-code": `${agents.codeFontSize}px`,
          // Keep the bundled 13px/22px code ratio at the chosen size.
          "--lh-code": `${Math.round((agents.codeFontSize * 22) / 13)}px`,
        }
      : {}),
  } as CSSProperties;

  const indicator = indicatorShown
    ? {
        size: Math.max(1, baseSize + fontZoom),
        offset: fontZoom,
        reset: () => {
          stepSurface(0);
          restoreFocus();
        },
        escape: restoreFocus,
        dismiss: dismissIndicator,
      }
    : null;

  return { fontZoom, zoomStyle, customChat, indicator };
}
