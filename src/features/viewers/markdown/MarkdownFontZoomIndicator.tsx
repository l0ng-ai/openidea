import { useCallback, useEffect, useRef, useState } from "react";
import { FontZoomIndicator } from "@/ui";
import { stepMarkdownPreviewFontZoom } from "./live";

let activeMarkdownIndicator: { key: object; dismiss: () => void } | null = null;

function showMarkdownIndicator(key: object, dismiss: () => void) {
  if (activeMarkdownIndicator && activeMarkdownIndicator.key !== key) {
    activeMarkdownIndicator.dismiss();
  }
  activeMarkdownIndicator = { key, dismiss };
}

function forgetMarkdownIndicator(key: object) {
  if (activeMarkdownIndicator?.key === key) activeMarkdownIndicator = null;
}

export interface MarkdownFontZoomIndicatorState {
  size: number;
  offset: number;
  reset: () => void;
  escape: () => void;
  dismiss: () => void;
}

/** Tracks transient font zoom indicator state for a Markdown Preview or Rich Editor pane. */
export function useMarkdownFontZoomIndicator(
  path: string,
  rootRef: { current: HTMLElement | null },
  baseFontSize: number,
  fontZoom: number,
  onFocusSurface?: () => void,
): {
  stepZoom: (delta: number) => void;
  indicator: MarkdownFontZoomIndicatorState | null;
} {
  const [visible, setVisible] = useState(false);
  const keyRef = useRef({});
  const onFocusRef = useRef(onFocusSurface);
  useEffect(() => {
    onFocusRef.current = onFocusSurface;
  }, [onFocusSurface]);

  const dismiss = useCallback(() => {
    forgetMarkdownIndicator(keyRef.current);
    setVisible(false);
  }, []);

  useEffect(() => {
    const key = keyRef.current;
    return () => forgetMarkdownIndicator(key);
  }, []);

  const stepZoom = useCallback(
    (delta: number) => {
      const changed = stepMarkdownPreviewFontZoom(path, rootRef.current, delta);
      if (delta === 0) {
        dismiss();
        return;
      }
      if (!changed) return;
      showMarkdownIndicator(keyRef.current, dismiss);
      setVisible(true);
    },
    [path, rootRef, dismiss],
  );

  const indicator: MarkdownFontZoomIndicatorState | null = visible
    ? {
        size: Math.max(4, baseFontSize + fontZoom),
        offset: fontZoom,
        reset: () => {
          onFocusRef.current?.();
          stepZoom(0);
        },
        escape: () => onFocusRef.current?.(),
        dismiss,
      }
    : null;

  return { stepZoom, indicator };
}

/** Shows a Markdown preview or rich editor surface's current font size while it is being zoomed. */
export function MarkdownFontZoomIndicator({ indicator }: { indicator: MarkdownFontZoomIndicatorState | null }) {
  if (!indicator) return null;
  return (
    <FontZoomIndicator
      label="Markdown font size"
      size={indicator.size}
      offset={indicator.offset}
      settingsPage="languages.markdown#previewFontSize"
      settingsTitle="Open Markdown Settings"
      onReset={indicator.reset}
      onEscape={indicator.escape}
      onDismiss={indicator.dismiss}
    />
  );
}
