import { useState } from "react";
import type { AgentTask } from "@/bindings";
import { tx } from "@/platform/i18n";
import { Checkbox } from "@/ui";
import { ask } from "@/workbench/messages";
import { useAgents } from "./store";
import styles from "./deleteTasksDialog.module.css";

/** Built-in agents whose CLI keeps its own history of a session on disk. */
const RECORDING_AGENTS = new Set(["claude", "codex", "copilot"]);

function recordsSessions(task: AgentTask): boolean {
  const provider = useAgents.getState().providers.find((p) => p.id === task.provider);
  return RECORDING_AGENTS.has(provider?.base ?? task.provider);
}

function SessionOption({ label, onChange }: { label: string; onChange: (checked: boolean) => void }) {
  const [checked, setChecked] = useState(false);
  return (
    <Checkbox
      className={styles.option}
      checked={checked}
      label={label}
      onChange={(value) => {
        setChecked(value);
        onChange(value);
      }}
    />
  );
}

export interface DeleteTasksChoice {
  removeWorktree: boolean;
  deleteSession: boolean;
}

/** Asks before deleting `tasks`; null when cancelled. */
export async function confirmDeleteTasks(tasks: readonly AgentTask[]): Promise<DeleteTasksChoice | null> {
  const task = tasks[0]!;
  const multiple = tasks.length > 1;
  const worktree = tasks.some((t) => t.isolation === "worktree");
  const message = multiple
    ? tx`Delete ${tasks.length} agent tasks? Their branches and files outside worktrees are kept.`
    : worktree
      ? tx`Delete “${task.title}”? Its branch ${task.branch ?? ""} is kept.`
      : tx`Delete “${task.title}”? Files it changed are kept.`;
  let deleteSession = false;
  const r = await ask({
    title: multiple ? "Delete Agent Tasks" : "Delete Agent Task",
    body: tasks.some(recordsSessions) ? (
      <>
        <div>{message}</div>
        <SessionOption
          label={
            multiple
              ? "Also move the agents' own session histories to the Trash"
              : "Also move the agent's own session history to the Trash"
          }
          onChange={(checked) => (deleteSession = checked)}
        />
      </>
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
  return r.button === "ok" ? { removeWorktree: worktree && r.checked, deleteSession } : null;
}
