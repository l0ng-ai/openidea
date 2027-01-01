/** Asking before grid rows with unsubmitted edits are replaced by others. */
import { tx } from "@/platform/i18n";
import { ask, confirm } from "@/workbench/messages";
import { hasEdits, type PendingEdits } from "./model";

const dataWillBeLost = () => tx("Changes are not submitted. Data will be lost. Continue?");

/** Runs `replaceRows`, which drops `edits`; with any pending, only once the user agreed. */
export function discardingEdits(edits: PendingEdits | undefined, replaceRows: () => void): void {
  if (!edits || !hasEdits(edits)) {
    replaceRows();
    return;
  }
  void confirm({
    title: "Ignore Unsubmitted Changes",
    message: dataWillBeLost(),
    ok: "Continue",
    icon: "warning",
  }).then((ok) => {
    if (ok) replaceRows();
  });
}

/** Asked when Auto-Refresh is due and would drop the edits: true to refresh, false to pause it (IDEA's GridAutoRefresher). */
export async function confirmAutoRefresh(): Promise<boolean> {
  const { button } = await ask({
    title: "Auto-Refresh",
    body: dataWillBeLost(),
    icon: "warning",
    buttons: [
      { id: "refresh", label: "Refresh", primary: true },
      { id: "cancel", label: "Pause Auto-Refresh" },
    ],
  });
  return button === "refresh";
}
