import type { AgentEntry, AgentRetry, AgentTask } from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { Spinner, T, tooltipAttrs } from "@/ui";
import { useEffect, useRef, useState } from "react";
import styles from "../Session.module.css";
import { retryParts } from "../composerModel";
import { formatClockTooltip, formatDuration, formatIdleAge } from "../conversation";
import { isWaitingForNetwork, subagentWorking, type SubagentEntry } from "../model";
import { asksInCard } from "../permission";
import { commandProgram } from "../shellCommand";
import { lastTurnActivityMs, toolRun } from "../timeline";
import { ACTIVITY_STATUS, activityOf } from "../workingStatus";
import { useNow, type UserEntry } from "./shared";

/** Quiet period (ms) before the working row surfaces a last-activity heartbeat. */
const HEARTBEAT_IDLE_MS = 60_000;

/** The agent lost its API connection (or was refused) and retries on its own. */
function Retrying({ retry }: { retry: AgentRetry }) {
  const tx = useTx();
  const now = useNow(1000);
  const { attempt, wait } = retryParts(retry, now);
  return (
    <span className={styles.retrying} title={retry.error ?? undefined}>
      {wait > 0
        ? tx`API request failed, retrying in ${wait}s (attempt ${attempt})`
        : tx`API request failed, retrying (attempt ${attempt})`}
    </span>
  );
}

export function Elapsed({ since }: { since: number }) {
  const now = useNow(1000);
  return <span className={styles.muted}>{formatDuration(now - since)}</span>;
}

/** Total turn elapsed time, plus a last-activity heartbeat once updates have been quiet for ≥1m. */
function TurnTiming({ since, lastActivity }: { since: number | null; lastActivity: number | null }) {
  const tx = useTx();
  const now = useNow(1000);
  const idle = lastActivity != null ? now - lastActivity : null;
  const showHeartbeat = idle != null && idle >= HEARTBEAT_IDLE_MS;
  if (since == null && !showHeartbeat) return null;
  return (
    <span className={styles.workingTiming}>
      {since != null && <span className={styles.muted}>{formatDuration(Math.max(0, now - since))}</span>}
      {showHeartbeat && (
        <>
          {since != null && (
            <span className={styles.muted} aria-hidden="true">
              ·
            </span>
          )}
          <span className={styles.muted} {...tooltipAttrs(formatClockTooltip(lastActivity!), undefined, true)}>
            {formatMessage(tx("Updated {age} ago"), { age: formatIdleAge(idle) })}
          </span>
        </>
      )}
    </span>
  );
}

/** Tracks the latest streamed activity observed while mounted without counting the initial mount as fresh activity. */
function useStreamedActivityMs(key: string, revision: number | undefined): number | null {
  const [at, setAt] = useState<number | null>(null);
  const prev = useRef({ key, revision });
  useEffect(() => {
    if (prev.current.key !== key) {
      prev.current = { key, revision };
      setAt(null);
      return;
    }
    if (revision !== undefined && prev.current.revision !== revision) {
      prev.current = { key, revision };
      setAt(Date.now());
    }
  }, [key, revision]);
  return at;
}

/**
 * The end of the conversation while the agent works on it: what it is doing (starting, working,
 * retrying the API) and for how long. Hidden while it waits for an approval, which says so itself.
 */
export function WorkingRow({
  task,
  entries,
  subagent,
  revision,
}: {
  task: AgentTask;
  entries: AgentEntry[] | null;
  subagent: SubagentEntry | null;
  revision?: number;
}) {
  const streamedAt = useStreamedActivityMs(`${task.id}:${subagent?.id ?? ""}`, revision);
  if (subagent) {
    if (!subagentWorking(subagent.status)) return null;
    const persisted = entries ? lastTurnActivityMs(entries, -1) : null;
    const lastActivity =
      persisted != null && streamedAt != null ? Math.max(persisted, streamedAt) : (persisted ?? streamedAt);
    return (
      <div className={styles.working} role="status">
        <Spinner size={12} />
        {subagent.status === "needsInput" ? <T>Waiting for your answer…</T> : <WorkingLabel turn={entries ?? []} />}
        <TurnTiming since={subagent.startedMs ?? null} lastActivity={lastActivity} />
      </div>
    );
  }
  if (task.status !== "running" && task.status !== "starting") return null;
  if (entries?.some((e) => e.type === "permission" && !e.chosen && !asksInCard(e))) return null;
  const userAt = entries?.findLastIndex((e) => e.type === "user") ?? -1;
  const lastUser = userAt >= 0 ? (entries![userAt] as UserEntry) : undefined;
  const turnStart = entries?.findLastIndex((e) => e.type === "user" && !e.steered) ?? -1;
  const persisted = entries ? lastTurnActivityMs(entries, turnStart >= 0 ? turnStart : userAt) : null;
  const lastActivity =
    persisted != null && streamedAt != null ? Math.max(persisted, streamedAt) : (persisted ?? streamedAt);
  const since = lastUser?.sentMs != null && !lastUser.doneMs ? lastUser.sentMs : null;
  return (
    <div className={styles.working} role="status">
      <Spinner size={12} />
      {isWaitingForNetwork(task) ? (
        <span className={styles.retrying}>
          <T>Waiting for network connection…</T>
        </span>
      ) : task.retry ? (
        <Retrying retry={task.retry} />
      ) : task.status === "starting" ? (
        <T>Starting the agent…</T>
      ) : task.turnEnded ? (
        <T>Running a subagent…</T>
      ) : (
        <WorkingLabel turn={entries?.slice(userAt + 1) ?? []} />
      )}
      <TurnTiming since={since} lastActivity={lastActivity} />
    </div>
  );
}

/** What the agent is doing, from the turn's latest output. */
function WorkingLabel({ turn }: { turn: AgentEntry[] }) {
  const tx = useTx();
  const activity = activityOf(turn) ?? "working";
  const entry = turn.at(-1);
  if (activity === "running" && entry?.type === "tool") {
    const command = entry.command || toolRun(entry).command;
    const program = command && commandProgram(command);
    if (program) return tx("Running {program}…").replace("{program}", program);
  }
  return tx(ACTIVITY_STATUS[activity]);
}
