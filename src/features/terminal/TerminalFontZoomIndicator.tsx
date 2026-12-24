import { useEffect, useState } from "react";
import { FontZoomIndicator } from "@/ui";
import type { TerminalFontZoomState, TerminalSession } from "./session";

/** Shows a terminal pane's current font size while it is being zoomed. */
export function TerminalFontZoomIndicator({ session }: { session: TerminalSession | undefined }) {
  const [zoom, setZoom] = useState<TerminalFontZoomState | null>(null);

  useEffect(() => {
    if (!session) return;
    return session.onFontZoom(setZoom);
  }, [session]);

  if (!session || !zoom) return null;
  return (
    <FontZoomIndicator
      label="Terminal font size"
      size={zoom.size}
      offset={zoom.offset}
      settingsPage="tools.terminal#font"
      settingsTitle="Open Terminal Settings"
      onReset={() => {
        session.focus();
        session.stepFontSize(0);
      }}
      onEscape={() => session.focus()}
      onDismiss={() => setZoom(null)}
    />
  );
}
