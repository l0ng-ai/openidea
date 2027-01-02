import { confirm } from "./messages";

/** The same discard decision for closing a merge tab, a project or its window. */
export function confirmDiscardMergeResult() {
  return confirm({
    title: "Cancel Merge",
    message: "Exit without applying the changes made in the result?",
    ok: "Exit",
    icon: "warning",
  });
}
