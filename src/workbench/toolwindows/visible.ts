/** Which registered tool windows are there and shown, apart from the views that draw them. */
import { useCallback, useMemo } from "react";
import { useAiEnabled } from "@/platform/aiPolicy";
import { useProject } from "@/platform/project";
import { useContributions, type ToolWindowAnchor, type ToolWindowContribution } from "../contributions";
import {
  panelSlotOf,
  placed,
  SLOTS,
  slotAnchor,
  useToolWindowLayout,
  type SlotRecord,
  type ToolWindowSlot,
} from "./store";

function byOrder(a: ToolWindowContribution, b: ToolWindowContribution) {
  return (a.order ?? 100) - (b.order ?? 100) || a.title.localeCompare(b.title);
}

/** Registered tool windows available in the current state (project open or not). */
export function useToolWindows(): ToolWindowContribution[] {
  const map = useContributions((s) => s.toolWindows);
  const placements = useToolWindowLayout((s) => s.placements);
  const hasProject = useProject((s) => !!s.project);
  const aiEnabled = useAiEnabled();
  return useMemo(
    () =>
      [...map.values()]
        .filter((t) => (hasProject || t.requiresProject === false) && (t.visible?.() ?? true))
        .map((t) => placed(t, placements))
        .sort(byOrder),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- aiEnabled re-evaluates `visible` predicates
    [map, hasProject, placements, aiEnabled],
  );
}

/** The area a window (placements applied) opens in: its "Open In" area while that setting is on, else its button's. */
export function usePanelSlot(): (w: ToolWindowContribution) => ToolWindowSlot {
  const placements = useToolWindowLayout((s) => s.placements);
  const enabled = useProject((s) => s.settings?.appearance?.toolWindowOpenIn === true);
  return useCallback((w) => panelSlotOf(w, placements, enabled), [placements, enabled]);
}

/** Visible window per area, ignoring ids that aren't registered (yet) or don't dock there. */
export function useEffectiveMaximized(windows: ToolWindowContribution[]): ToolWindowAnchor | null {
  const visible = useToolWindowLayout((s) => s.visible);
  const maximized = useToolWindowLayout((s) => s.maximized);
  const panelSlot = usePanelSlot();
  return useMemo(() => {
    if (!maximized) return null;
    const hasVisible = ([maximized, `${maximized}-split`] as const).some((slot) => {
      const id = visible[slot];
      return !!id && windows.some((w) => w.id === id && panelSlot(w) === slot);
    });
    return hasVisible ? maximized : null;
  }, [visible, windows, maximized, panelSlot]);
}

export function useEffectiveVisible(windows: ToolWindowContribution[]): SlotRecord {
  const visible = useToolWindowLayout((s) => s.visible);
  const effectiveMaximized = useEffectiveMaximized(windows);
  const panelSlot = usePanelSlot();
  return useMemo(() => {
    const out = {} as SlotRecord;
    for (const slot of SLOTS) {
      const id = visible[slot];
      out[slot] =
        id &&
        windows.some(
          (w) =>
            w.id === id && panelSlot(w) === slot && (!effectiveMaximized || slotAnchor(slot) === effectiveMaximized),
        )
          ? id
          : null;
    }
    return out;
  }, [visible, windows, effectiveMaximized, panelSlot]);
}
