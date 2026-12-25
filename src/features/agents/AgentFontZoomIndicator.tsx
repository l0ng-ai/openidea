import { FontZoomIndicator } from "@/ui";
import type { AgentFontZoomIndicatorState } from "./fontZoom";

/** Shows an Agent chat surface's current font size while it is being zoomed. */
export function AgentFontZoomIndicator({ indicator }: { indicator: AgentFontZoomIndicatorState | null }) {
  if (!indicator) return null;
  return (
    <FontZoomIndicator
      label="Agent font size"
      size={indicator.size}
      offset={indicator.offset}
      settingsPage="agents.chat#font"
      settingsTitle="Open Agent Settings"
      onReset={indicator.reset}
      onEscape={indicator.escape}
      onDismiss={indicator.dismiss}
    />
  );
}
