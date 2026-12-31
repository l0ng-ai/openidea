/** Status bar widget: how many files wait for Keep or Undo, whichever tab is open. */
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { BarButton, Icon } from "@/ui";
import { queueFiles, useReview } from "./store";

export function ReviewStatus() {
  const tx = useTx();
  const count = queueFiles(useReview((s) => s.files)).length;
  if (!count) return null;
  return (
    <BarButton
      tooltip={tx("Go to the next agent change waiting for Keep or Undo")}
      shortcut={shortcutLabel("agents.review.nextChange")}
      onClick={() => void executeAction("agents.review.nextChange")}
    >
      <Icon name="diff" size={13} />
      {count === 1 ? tx`${count} file to review` : tx`${count} files to review`}
    </BarButton>
  );
}
