import { useState } from "react";
import type { AgentTask, SessionHistory } from "@/bindings";
import { tx } from "@/platform/i18n";
import { Checkbox } from "@/ui";
import { ask } from "@/workbench/messages";
import { useAgents } from "./store";
import styles from "./deleteTasksDialog.module.css";

/** How the agent of `task` keeps the sessions OpenIDEA sees: what deleting can remove. */
export function sessionHistoryOf(task: AgentTask): SessionHistory {
  const providers = useAgents.getState().providers;
  const provider = providers.find((p) => p.id === task.provider);
  return provider?.sessionHistory ?? "none";
}

export interface DeleteTasksChoice {
  deleteSession: boolean;
}

/** A checkbox whose state the dialog reads when it closes. */
function HistoryOption({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const [value, setValue] = useState(checked);
  return (
    <Checkbox
      className={styles.option}
      checked={value}
      label={label}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

/**
 * Asks before deleting `tasks`; null when cancelled. Worktrees and branches are never removed, so
 * the only choice is what happens to the agents' own session records — pre-ticked, because the
 * first Delete in a new install should show what it takes with it.
 */
export async function confirmDeleteTasks(tasks: readonly AgentTask[]): Promise<DeleteTasksChoice | null> {
  const task = tasks[0]!;
  const multiple = tasks.length > 1;
  const histories = new Set(tasks.map(sessionHistoryOf));
  const message = multiple
    ? tx`Delete ${tasks.length} agent tasks? Their worktrees, branches and files are kept.`
    : tx`Delete “${task.title}”? Its worktree${task.branch ? ` and branch ${task.branch}` : ""} and files are kept.`;
  const removable = [...histories].filter((h) => h !== "none");
  const protocol = histories.has("protocol");
  const label = multiple
    ? protocol
      ? "Also delete the agents' own session records, permanently"
      : "Also move the agents' own session records to the Trash"
    : protocol
      ? "Also delete the agent's own session record, permanently"
      : "Also move the agent's own session record to the Trash";
  let deleteSession = removable.length > 0;
  const r = await ask({
    title: multiple ? "Delete Agent Tasks" : "Delete Agent Task",
    body: removable.length ? (
      <>
        <div>{message}</div>
        <HistoryOption label={label} checked={deleteSession} onChange={(checked) => (deleteSession = checked)} />
        {/* An agent that owns its sessions has no trash: say so where the choice is made. */}
        {protocol && (
          <div className={styles.note}>
            {multiple
              ? tx("The agents that keep no trash delete their sessions permanently.")
              : tx("This agent keeps no trash of its sessions.")}
          </div>
        )}
      </>
    ) : (
      message
    ),
    icon: "warning",
    buttons: [{ id: "ok", label: "Delete", primary: true }],
  });
  return r.button === "ok" ? { deleteSession: deleteSession && removable.length > 0 } : null;
}
