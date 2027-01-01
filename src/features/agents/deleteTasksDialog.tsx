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

/** The subagent sessions of `tasks`, counting the ones a task started under another subagent. */
export function subagentSessionCount(tasks: readonly AgentTask[]): number {
  const ids = new Set(tasks.flatMap((task) => (task.subagents ?? []).map((sub) => sub.id)));
  return ids.size;
}

export interface DeleteTasksChoice {
  removeWorktree: boolean;
  deleteSession: boolean;
}

/**
 * The dialog's body: the message, the history option (unticked, so the task alone goes unless the
 * user says otherwise) and, while that option is on, what it cannot bring back.
 */
function DeleteBody({
  message,
  label,
  permanent,
  subagents,
  onHistory,
}: {
  message: string;
  label: string;
  permanent: string | null;
  subagents: number;
  onHistory: (checked: boolean) => void;
}) {
  const [history, setHistory] = useState(false);
  return (
    <>
      <div>{message}</div>
      <Checkbox
        className={styles.option}
        checked={history}
        label={label}
        onChange={(checked) => {
          setHistory(checked);
          onHistory(checked);
        }}
      />
      {/* An agent that keeps no trash cannot bring its sessions back, and the choice covers every
          subagent session of the tasks: said where the choice is made, and only once it is on. */}
      {history && permanent && <div className={styles.note}>{permanent}</div>}
      {history && subagents > 0 && (
        <div className={styles.note}>
          {subagents === 1
            ? tx`It includes the session record of ${subagents} subagent session.`
            : tx`It includes the session records of ${subagents} subagent sessions.`}
        </div>
      )}
    </>
  );
}

/**
 * Asks before deleting `tasks`; null when cancelled. Worktrees are the user's to keep or remove, as
 * before, and the agents' own session records start unticked: the default keeps what the CLIs show.
 */
export async function confirmDeleteTasks(tasks: readonly AgentTask[]): Promise<DeleteTasksChoice | null> {
  const task = tasks[0]!;
  const multiple = tasks.length > 1;
  const histories = new Set(tasks.map(sessionHistoryOf));
  const worktree = tasks.some((t) => t.isolation === "worktree");
  const message = multiple
    ? tx`Delete ${tasks.length} agent tasks? Their branches and files outside worktrees are kept.`
    : worktree
      ? tx`Delete “${task.title}”? Its branch ${task.branch ?? ""} is kept.`
      : tx`Delete “${task.title}”? Files it changed are kept.`;
  const removable = [...histories].filter((h) => h !== "none");
  const protocol = histories.has("protocol");
  const subagents = subagentSessionCount(tasks);
  const label = multiple
    ? protocol
      ? tx("Also delete the agents' own session records, permanently")
      : tx("Also move the agents' own session records to the Trash")
    : protocol
      ? tx("Also delete the agent's own session record, permanently")
      : tx("Also move the agent's own session record to the Trash");
  let deleteSession = false;
  const r = await ask({
    title: multiple ? "Delete Agent Tasks" : "Delete Agent Task",
    body: removable.length ? (
      <DeleteBody
        message={message}
        label={label}
        permanent={
          protocol
            ? multiple
              ? tx("The agents that keep no trash delete their sessions permanently, and it cannot be undone.")
              : tx("This agent keeps no trash of its sessions, so deleting them cannot be undone.")
            : null
        }
        subagents={subagents}
        onHistory={(checked) => (deleteSession = checked)}
      />
    ) : (
      message
    ),
    icon: "warning",
    checkbox: worktree
      ? multiple
        ? "Also remove their worktree folders"
        : "Also remove its worktree folder"
      : undefined,
    checked: worktree,
    buttons: [{ id: "ok", label: "Delete", primary: true }],
  });
  return r.button === "ok"
    ? { removeWorktree: worktree && r.checked, deleteSession: deleteSession && removable.length > 0 }
    : null;
}
