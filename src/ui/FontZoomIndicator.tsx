import { useEffect, useState } from "react";
import { useTx } from "@/platform/i18n";
import { IconButton } from "./Button";
import styles from "./FontZoomIndicator.module.css";

export interface FontZoomIndicatorProps {
  /** Accessible name of the indicator group, e.g. "Editor font size". */
  label: string;
  /** Current font size in px, as the user sees it. */
  size: number;
  /** Font zoom offset in px; Reset is disabled at 0. */
  offset: number;
  /** Settings page opened by the gear button, e.g. "editor.general" or "agents.chat". */
  settingsPage: string;
  /** Tooltip/accessible label of the gear button, e.g. "Open Editor Settings". */
  settingsTitle: string;
  /** Resets this surface's font zoom. The indicator closes afterwards. */
  onReset: () => void;
  /** Called before Escape closes the indicator, to return focus to the zoomed surface. */
  onEscape?: () => void;
  /** Hides the indicator (timeout, Escape, Reset, Settings). */
  onDismiss: () => void;
  /** Optional style hook for surfaces with different placement. */
  className?: string;
}

/**
 * The transient "Font size: N px" popup shown while a surface zooms with ⌘/Ctrl+wheel
 * or the font-size actions. Matching PyCharm, it stays open while hovered or focused for
 * 5 s, resets the surface, links to its font settings, and closes on Escape.
 */
export function FontZoomIndicator({
  label,
  size,
  offset,
  settingsPage,
  settingsTitle,
  onReset,
  onEscape,
  onDismiss,
  className,
}: FontZoomIndicatorProps) {
  const tx = useTx();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (hovered || focused) return;
    const timer = setTimeout(onDismiss, 5000);
    return () => clearTimeout(timer);
  }, [size, offset, hovered, focused, onDismiss]);

  return (
    <div
      className={className ? `${styles.fontZoomIndicator} ${className}` : styles.fontZoomIndicator}
      role="group"
      aria-label={tx(label)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onEscape?.();
        onDismiss();
      }}
    >
      <span className={styles.fontZoomSize} role="status">
        {tx`Font size: ${size} px`}
      </span>
      <div className={styles.fontZoomActions}>
        <button
          type="button"
          className={styles.fontZoomReset}
          disabled={offset === 0}
          onClick={() => {
            onReset();
            onDismiss();
          }}
        >
          {tx("Reset Font Size")}
        </button>
        <IconButton
          icon="settings"
          size="small"
          title={settingsTitle}
          action="file.settings"
          actionArg={settingsPage}
          onClick={onDismiss}
        />
      </div>
    </div>
  );
}
