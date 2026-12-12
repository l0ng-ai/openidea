/**
 * Diff placement items for the diff toolbar's Settings menu: IDEA's "Show Diff in Editor Tab" /
 * "Show Diff in Separate Window", backed by `vcs.diffAsEditorTab` and moving the open diff along
 * with the default.
 */
import { executeAction, getAction } from "@/platform/actions";
import { auxiliaryWindow } from "@/platform/auxWindow";
import { isTauri } from "@/platform/ipc";
import { setDiffAsEditorTab, workflowSettings } from "@/platform/workflowSettings";
import type { MenuItem } from "@/ui";
import { setAllInOneDiff } from "./allInOneDiff";
import type { DiffData } from "./diffInput";

export interface DiffPlacementTarget {
  /** Diff request to open when moving from an editor tab to a separate window. */
  data: DiffData;
  /** Flush staged edits / sync live buffers before moving to a separate window. */
  beforeOpenWindow?: () => Promise<void>;
  /** Closes the current editor tab once its separate window is opened. */
  onClose?: () => void;
}

/** Whether the diff viewer can switch between an editor tab and a separate window. */
export function canSwitchDiffPlacement(
  data: Pick<DiffData, "embedded" | "stagingRange">,
  nonModal = workflowSettings().vcs.commit.nonModal,
): boolean {
  if (data.embedded || data.stagingRange || !nonModal) return false;
  return auxiliaryWindow()?.kind === "diff"
    ? !!getAction("vcs.showDiffInEditorTab")
    : !!getAction("vcs.showDiffInNewWindow");
}

async function switchToEditorTab() {
  try {
    await setDiffAsEditorTab(true);
  } catch (error) {
    console.warn("cannot save diff placement setting", error);
    return;
  }
  if (auxiliaryWindow()?.kind === "diff") {
    await executeAction("vcs.showDiffInEditorTab");
  }
}

async function switchToSeparateWindow(target: DiffPlacementTarget) {
  try {
    await target.beforeOpenWindow?.();
  } catch {
    return; // Keep the diff open so an unsaved staged draft is not lost.
  }
  try {
    await setDiffAsEditorTab(false);
  } catch (error) {
    console.warn("cannot save diff placement setting", error);
    return;
  }
  setAllInOneDiff(false);
  if (auxiliaryWindow()?.kind === "diff" || !isTauri()) return;
  const { showDiffWindow } = await import("./DiffWindow");
  if (await showDiffWindow(target.data, () => {})) target.onClose?.();
}

/** Menu items for the diff toolbar's gear menu; empty when placement cannot be switched here. */
export function diffPlacementMenuItems(target: DiffPlacementTarget): MenuItem[] {
  if (!canSwitchDiffPlacement(target.data)) return [];
  const asEditorTab = workflowSettings().vcs.diffAsEditorTab;
  return [
    {
      id: "diffInEditorTab",
      label: "Show Diff in Editor Tab",
      checked: asEditorTab,
      run: () => void switchToEditorTab(),
    },
    {
      id: "diffInSeparateWindow",
      label: "Show Diff in Separate Window",
      checked: !asEditorTab,
      run: () => void switchToSeparateWindow(target),
    },
  ];
}
