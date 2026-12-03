/** Asking before grid rows with unsubmitted edits are replaced by others. */
import { tx } from "@/platform/i18n";
import { confirm } from "@/workbench/messages";
import { hasEdits, type PendingEdits } from "./model";

/** Runs `replaceRows`, which drops `edits`; with any pending, only once the user agreed. */
export function discardingEdits(edits: PendingEdits | undefined, replaceRows: () => void): void {
  if (!edits || !hasEdits(edits)) {
    replaceRows();
    return;
  }
  void confirm({
    title: "Ignore Unsubmitted Changes",
    message: tx("Changes are not submitted. Data will be lost. Continue?"),
    ok: "Continue",
    icon: "warning",
  }).then((ok) => {
    if (ok) replaceRows();
  });
}
