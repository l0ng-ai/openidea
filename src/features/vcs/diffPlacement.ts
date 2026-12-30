/** The diff settings menu moves the current viewer and sets the default for future diffs. */
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { auxiliaryWindow } from "@/platform/auxWindow";
import { isTauri } from "@/platform/ipc";
import { setDiffAsEditorTab, workflowSettings } from "@/platform/workflowSettings";
import type { MenuItem } from "@/ui";
import { combinedOf } from "./allInOneDiff";
import type { DiffData } from "./diffInput";

/** The tab closes only after the existing window action successfully opens its replacement. */
export interface DiffWindowMove {
  moveDiff: DiffData;
  onWindowOpened?: () => void;
}

interface DiffPlacementTarget {
  data: DiffData;
  /** Flush staged edits and sync live buffers before moving to a separate window. */
  beforeOpenWindow?: () => Promise<boolean>;
  onClose?: () => void;
}

const toTab = "vcs.showDiffInEditorTab";
const toWindow = "vcs.showDiffInNewWindow";

export function canSwitchDiffPlacement(
  { data, onClose }: DiffPlacementTarget,
  nonModal = workflowSettings().vcs.commit.nonModal,
): boolean {
  if (!isTauri() || !nonModal || data.embedded || data.stagingRange) return false;
  // Native diff launches cannot carry scratch buffers, review context or a combined viewer.
  if (data.context || data.annotations || [data.left, data.right].some((s) => s.type === "text" && s.editable))
    return false;
  const inWindow = auxiliaryWindow()?.kind === "diff";
  if (!inWindow && (!onClose || combinedOf(data))) return false;
  const action = getAction(inWindow ? toTab : toWindow);
  return !!action && isActionEnabled(action);
}

async function moveDiff(target: DiffPlacementTarget, asTab: boolean) {
  if (!asTab) {
    try {
      if (target.beforeOpenWindow && !(await target.beforeOpenWindow())) return;
    } catch {
      return; // A failed save keeps the draft and its viewer in place.
    }
  }
  try {
    await setDiffAsEditorTab(asTab);
  } catch (error) {
    console.warn("cannot save diff placement setting", error);
    return;
  }
  if (asTab) await executeAction(toTab);
  else
    await executeAction(toWindow, { moveDiff: target.data, onWindowOpened: target.onClose } satisfies DiffWindowMove);
}

export function diffPlacementMenuItems(target: DiffPlacementTarget): MenuItem[] {
  if (!canSwitchDiffPlacement(target)) return [];
  const asTab = auxiliaryWindow()?.kind === "diff";
  return [
    {
      id: asTab ? toTab : toWindow,
      label: asTab ? "Show Diff in Editor Tab" : "Show Diff in Separate Window",
      icon: asTab ? "editor-only" : "external-link",
      run: () => void moveDiff(target, asTab),
    },
  ];
}
