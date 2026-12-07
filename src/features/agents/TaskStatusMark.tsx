/**
 * The tab strip's agent status indicator (#2233): a spinner while the task is busy, then a
 * dot only while something waits for you (a finished reply not yet read, a question, an error).
 */
import { Badge, Spinner, tooltipAttrs } from "@/ui";
import { useTx } from "@/platform/i18n";
import { isBusy, isInterrupted, isWaitingForNetwork, taskStatusLabel } from "./model";
import { useAgents } from "./store";

export function TaskStatusMark({ task }: { task: string }) {
  const tx = useTx();
  const current = useAgents((s) => s.tasks.get(task));
  const unread = useAgents((s) => s.unread.has(task));
  if (!current) return null;
  const { status } = current;
  const waitingNetwork = isWaitingForNetwork(current);
  const interrupted = isInterrupted(current);
  // Waiting for you (or waiting for network / interrupted) is a dot, not a spinner.
  const busy = isBusy(status) && status !== "needsInput" && !waitingNetwork;
  const tone =
    status === "failed" || status === "limited"
      ? "danger"
      : status === "needsInput" || waitingNetwork || interrupted
        ? "warning"
        : status === "ready" && unread
          ? "success"
          : null;
  if (!busy && !tone) return null;
  const label = tx(taskStatusLabel(current));
  return (
    <span {...tooltipAttrs(label, undefined, true)} style={{ display: "inline-flex", alignItems: "center" }}>
      {busy ? (
        <Spinner size={10} variant="spokes" label={label} />
      ) : (
        <Badge dot tone={tone!}>
          {label}
        </Badge>
      )}
    </span>
  );
}
