/** The chat's plan card: review the plan, then execute it, adjust it, or continue planning. */
import type { AgentEntry, AgentTask } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { Button, Icon, IconButton } from "@/ui";
import clsx from "clsx";
import { useEffect, useState } from "react";
import { planModeChoice, planOffMode } from "../composerModel";
import { currentPlanDocument, openTaskPlan } from "../planDocument";
import styles from "../Session.module.css";
import { sendMessage, setTaskConfig, updateComposer, useAgents } from "../store";

const EXECUTE_PLAN_PROMPT = "Execute the plan you just created.";

export const MAX_AUTO_OPENED_PLANS = 100;
const autoOpenedPlans = new Map<string, true>();

/** Records a plan snapshot as auto-opened; bounded LRU so long-lived windows don't grow forever. */
export function markPlanAutoOpened(key: string): boolean {
  if (autoOpenedPlans.has(key)) {
    autoOpenedPlans.delete(key);
    autoOpenedPlans.set(key, true);
    return false;
  }
  autoOpenedPlans.set(key, true);
  if (autoOpenedPlans.size > MAX_AUTO_OPENED_PLANS) {
    const oldest = autoOpenedPlans.keys().next().value;
    if (oldest !== undefined) autoOpenedPlans.delete(oldest);
  }
  return true;
}

export function resetAutoOpenedPlans(): void {
  autoOpenedPlans.clear();
}

export function PlanCard({ task, entries }: { task: AgentTask; entries: AgentEntry[] | null }) {
  const tx = useTx();
  const choice = planModeChoice(task.config);
  const fallbackPlan = useAgents((s) => s.composers.get(task.id)?.planMode ?? false);
  const planActive = choice ? choice.option.current === choice.value : fallbackPlan;
  const doc = currentPlanDocument(entries);
  const artifact = !!doc && (choice ? doc.hasPlanFile || doc.hasPlanItems : doc.fromPlanPrompt);
  const ready = task.status === "ready" && planActive && !!doc && artifact;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fingerprint = doc?.fingerprint ?? "";
  const path = doc?.path ?? null;

  useEffect(() => {
    if (!ready || !doc || dismissed === fingerprint) return;
    const key = `${task.id}:${fingerprint}`;
    if (!markPlanAutoOpened(key)) return;
    openTaskPlan(task.id, doc, { side: true, focus: false });
  }, [ready, dismissed, fingerprint, path, task.id, doc]);

  if (!ready || !doc || dismissed === fingerprint) return null;

  const modelOption = task.config.find((option) => option.category === "model");
  const model =
    modelOption?.values.find((value) => value.value === modelOption.current)?.name ??
    modelOption?.current ??
    task.model;

  const run = async (goal: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (choice) {
        const next = planOffMode(choice.option);
        if (next) await setTaskConfig(task.id, choice.option.id, next);
      }
      updateComposer(task.id, {
        text: EXECUTE_PLAN_PROMPT,
        files: [],
        images: [],
        planMode: false,
        goalMode: goal,
      });
      await sendMessage(task.id, false);
    } catch (e) {
      if (choice) {
        await setTaskConfig(task.id, choice.option.id, choice.value).catch(() => undefined);
        updateComposer(task.id, { goalMode: false });
      } else {
        updateComposer(task.id, { planMode: true, goalMode: false });
      }
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const refine = async () => {
    const text = feedback.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      updateComposer(task.id, { text, files: [], images: [] });
      await sendMessage(task.id, false);
      setFeedback("");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className={clsx(styles.questionCard, styles.planCard, styles.questionCardPinned)}
      aria-label={tx("Implement this plan?")}
      data-testid="plan-card"
    >
      <div className={styles.planHeader}>
        <span className={styles.planTitle}>{tx("Implement this plan?")}</span>
        <span className={styles.planHeaderMeta}>
          {doc.path && (
            <Button
              variant="ghost"
              size="small"
              icon="plan"
              disabled={busy}
              onClick={() => openTaskPlan(task.id, doc, { side: true, focus: true })}
            >
              {tx("Open Plan")}
            </Button>
          )}
          {model && <span className={styles.planModel}>{model}</span>}
        </span>
      </div>
      <div className={styles.planOptions} role="group" aria-label={tx("Implement this plan?")}>
        <button type="button" className={styles.planOption} disabled={busy} onClick={() => void run(false)}>
          <span className={styles.planOptionIcon} aria-hidden="true">
            <Icon name="check" size={14} />
          </span>
          <span className={styles.planOptionText}>
            <span className={styles.planOptionTitle}>{tx("Execute the plan")}</span>
            <span className={styles.planOptionDesc}>{tx("Follow the current plan to complete the task.")}</span>
          </span>
        </button>
        <button type="button" className={styles.planOption} disabled={busy} onClick={() => void run(true)}>
          <span className={styles.planOptionIcon} aria-hidden="true">
            <Icon name="step-active" size={14} />
          </span>
          <span className={styles.planOptionText}>
            <span className={styles.planOptionTitle}>{tx("Execute in goal mode")}</span>
            <span className={styles.planOptionDesc}>
              {tx("Work toward the goal, keep going, and adjust the next steps based on results.")}
            </span>
          </span>
        </button>
      </div>
      {error && (
        <span className={styles.error} role="alert">
          {error}
        </span>
      )}
      <div className={styles.planFooter}>
        <form
          className={styles.planAdjust}
          onSubmit={(event) => {
            event.preventDefault();
            void refine();
          }}
        >
          <Icon name="edit" size={14} className={styles.planAdjustIcon} />
          <input
            className={styles.planInput}
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            placeholder={tx("Tell the agent how the plan should change…")}
            aria-label={tx("Tell the agent how the plan should change…")}
            disabled={busy}
          />
          <IconButton
            type="submit"
            icon="arrow-up"
            title={tx("Send plan changes")}
            size="small"
            disabled={busy || !feedback.trim()}
          />
        </form>
        <Button variant="secondary" size="small" disabled={busy} onClick={() => setDismissed(fingerprint)}>
          {tx("Not now")}
        </Button>
      </div>
    </section>
  );
}
