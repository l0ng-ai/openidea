import { FontZoomIndicator } from "@/ui";
import type { AgentFontZoomIndicatorState } from "./fontZoom";

/** Shows an Agent surface's current font size while it is being zoomed. */
export function AgentFontZoomIndicator({
  indicator,
  label = "Agent font size",
  settingsPage = "agents.chat#font",
  settingsTitle = "Open Agent Settings",
}: {
  indicator: AgentFontZoomIndicatorState | null;
  label?: string;
  settingsPage?: string;
  settingsTitle?: string;
}) {
  if (!indicator) return null;
  return (
    <FontZoomIndicator
      label={label}
      size={indicator.size}
      offset={indicator.offset}
      settingsPage={settingsPage}
      settingsTitle={settingsTitle}
      onReset={indicator.reset}
      onEscape={indicator.escape}
      onDismiss={indicator.dismiss}
    />
  );
}
