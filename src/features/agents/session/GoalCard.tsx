/** Goal panel above the composer: shows progress and lets the user edit, pause, resume or delete the goal. */
import type { AgentEntry, AgentTask } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { Button, Icon, IconButton } from "@/ui";
import clsx from "clsx";
import { useState } from "react";
import { formatDuration } from "../conversation";
import { currentTurnCompletedGoal, goalRoundLabel, type TaskGoal } from "../goalMode";
import { deleteGoal, pauseGoal, resumeGoal, updateGoalObjective, useTaskGoal } from "../store";
import styles from "../Session.module.css";
import { useNow } from "./shared";

function goalStatusLabel(goal: TaskGoal, tx: ReturnType<typeof useTx>): string {
  if (goal.status === "paused") return tx("Paused");
  if (goal.status === "completed") return tx("Completed");
  return tx("In progress");
}

export function GoalCard({ task, entries }: { task: AgentTask; entries: AgentEntry[] | null }) {
  const tx = useTx();
  const goal = useTaskGoal(task.id);
  const now = useNow(goal?.status === "active" ? 1000 : 60_000);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(goal?.objective ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!goal || task.status === "archived") return null;

  const completed = goal.status === "completed" || (goal.status === "active" && currentTurnCompletedGoal(entries));
  const elapsed = formatDuration(Math.max(0, (goal.status === "active" ? now : goal.updatedAtMs) - goal.startedAtMs));

  const run = async (action: () => void | Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveObjective = () => {
    const text = draft.trim();
    if (!text) return;
    updateGoalObjective(task.id, text);
    setEditing(false);
  };

  return (
    <section
      className={clsx(styles.questionCard, styles.goalCard, styles.questionCardPinned)}
      aria-label={tx("Goal")}
      data-testid="goal-card"
    >
      <div className={styles.goalHeader}>
        <span className={styles.goalTitle}>
          <Icon name="step-active" size={14} />
          <span>{tx("Goal")}</span>
          <span className={clsx(styles.goalStatus, completed && styles.goalStatusDone)}>
            {completed ? tx("Completed") : goalStatusLabel(goal, tx)}
          </span>
        </span>
        <span className={styles.goalMeta}>
          <span>{elapsed}</span>
          <span aria-label={tx("Rounds")}>
            {tx("Rounds")} {goalRoundLabel(goal)}
          </span>
        </span>
      </div>
      {editing ? (
        <form
          className={styles.goalEdit}
          onSubmit={(event) => {
            event.preventDefault();
            saveObjective();
          }}
        >
          <input
            className={styles.goalInput}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            aria-label={tx("Goal objective")}
            placeholder={tx("Describe the goal for this task…")}
            disabled={busy}
            autoFocus
          />
          <Button type="submit" variant="secondary" size="small" disabled={!draft.trim() || busy}>
            {tx("Save")}
          </Button>
          <Button
            variant="ghost"
            size="small"
            disabled={busy}
            onClick={() => {
              setDraft(goal.objective);
              setEditing(false);
            }}
          >
            {tx("Cancel")}
          </Button>
        </form>
      ) : (
        <p className={styles.goalObjective}>{goal.objective}</p>
      )}
      {error && (
        <span className={styles.error} role="alert">
          {error}
        </span>
      )}
      <div className={styles.goalActions}>
        {!completed &&
          (goal.status === "active" ? (
            <Button
              variant="secondary"
              size="small"
              icon="pause"
              disabled={busy}
              onClick={() => run(() => pauseGoal(task.id))}
            >
              {tx("Pause goal")}
            </Button>
          ) : (
            <Button
              variant="secondary"
              size="small"
              icon="resume"
              disabled={busy}
              onClick={() => void run(() => resumeGoal(task.id))}
            >
              {tx("Resume goal")}
            </Button>
          ))}
        <Button
          variant="ghost"
          size="small"
          icon="edit"
          disabled={busy || editing}
          onClick={() => {
            setDraft(goal.objective);
            setEditing(true);
          }}
        >
          {tx("Edit goal")}
        </Button>
        <span className={styles.goalSpacer} />
        <IconButton
          icon="trash"
          title={tx("Delete goal")}
          aria-label={tx("Delete goal")}
          size="small"
          disabled={busy}
          onClick={() => run(() => deleteGoal(task.id))}
        />
      </div>
    </section>
  );
}
