import { useTx } from "@/platform/i18n";
import { Icon } from "@/ui";
import clsx from "clsx";
import { memo } from "react";
import styles from "../Session.module.css";
import { formatDuration } from "../conversation";
import { runDuration, summarizeWork, workParts, type WorkSummary } from "../timeline";
import { liveTool, sameRow, type IndexedEntry, type ProcessRow, type ToolEntryData } from "./conversationRows";
import { Fold } from "./Folds";
import { commandTitle, type RowTask, samePropsExcept, shortTitle } from "./shared";
import { PlanEntry, ThoughtEntry, ToolEntry } from "./toolEntries";

/** "Edited 2 files · Ran 3 commands": top 2 most telling clauses, capped so the summary stays scannable. */
function workSummaryText(
  work: WorkSummary,
  tx: ReturnType<typeof useTx>,
  toolCalls: number,
  hasPlan: boolean,
): string[] {
  const all = workParts(work);
  const top = all.slice(0, 2).map((p) => tx(p.text).replace("{count}", String(p.count)));
  if (all.length > 2) {
    const restCount = all.slice(2).reduce((sum, p) => sum + p.count, 0);
    top.push(tx(restCount === 1 ? "1 other action" : "{count} other actions").replace("{count}", String(restCount)));
  }
  if (!top.length && toolCalls) top.push(`${toolCalls} ${tx(toolCalls === 1 ? "tool call" : "tool calls")}`);
  if (!top.length && work.thoughts) top.push(tx("Reasoning"));
  if (!top.length && hasPlan) top.push(tx("Plan"));
  return top;
}

interface ProcessRunProps {
  row: ProcessRow;
  task: RowTask;
  /** Conversation entries key (`task.id` or `entriesKey(task.id, subagent.id)`). */
  sessionKey?: string;
  lastIndex: number;
  busy: boolean;
  /** How long each finished thought took, by entry index. */
  thinking: ReadonlyMap<number, number> | null;
  /** Latest plan step progress within this turn, when a plan exists. */
  planSteps?: { done: number; total: number } | null;
  onDiagramDrawn: () => void;
}

/** Whether the run holds what the agent is doing right now. */
const holdsLive = ({ row, busy, lastIndex }: ProcessRunProps) =>
  busy && row.entries.some(({ index }) => index === lastIndex);

/** The rows, the thought durations and the last entry are rebuilt with every chunk: compare what the run paints. */
const sameRun = samePropsExcept<ProcessRunProps>({
  row: (a, b) => sameRow(a.row, b.row),
  busy: () => true,
  lastIndex: (a, b) => holdsLive(a) === holdsLive(b),
  planSteps: (a, b) => a.planSteps?.done === b.planSteps?.done && a.planSteps?.total === b.planSteps?.total,
  thinking: (a, b) =>
    a.row.entries.every(
      ({ index, entry }) => entry.type !== "thought" || a.thinking?.get(index) === b.thinking?.get(index),
    ),
});

/** Reasoning and tool calls between messages, folded into one row. */
export const ProcessRun = memo(function ProcessRun({
  row,
  task,
  sessionKey,
  lastIndex,
  busy,
  thinking,
  planSteps,
  onDiagramDrawn,
}: ProcessRunProps) {
  const tx = useTx();
  const tools = row.entries.filter(
    (item): item is IndexedEntry & { entry: ToolEntryData } => item.entry.type === "tool",
  );
  const rawEntries = row.entries.map(({ entry }) => entry);
  const work = summarizeWork(rawEntries);
  const elapsed = runDuration(rawEntries);
  const { added, removed } = work;
  const working = busy && row.entries.some(({ index }) => index === lastIndex);
  const hasPlan = row.entries.some(({ entry }) => entry.type === "plan" && entry.items.length > 0);
  const parts = workSummaryText(work, tx, tools.length, hasPlan);
  // What the run is doing now: the call still running, or the reasoning it ends with.
  const live = [...tools].reverse().find(({ entry }) => liveTool(entry))?.entry;
  const last = row.entries.at(-1)!.entry;
  const current = live
    ? live.kind === "execute"
      ? live.description || commandTitle(task, live.command, live.title || live.kind).title
      : shortTitle(task, live.title || live.kind)
    : working && last.type === "thought"
      ? tx("Thinking")
      : null;
  const durationLabel =
    !working && !live && elapsed != null && elapsed >= 1000
      ? tx("Worked {duration}").replace("{duration}", formatDuration(elapsed))
      : null;
  const summaryLabel = durationLabel ? `${durationLabel} · ${parts.join(" · ")}` : parts.join(" · ");
  return (
    <Fold
      id={`run:${row.index}`}
      className={clsx(styles.processRun, styles.process)}
      summary={
        <summary className={styles.processSummary}>
          <Icon name="chevron-right" size={12} className={styles.processChevron} />
          <span className={clsx(styles.processParts, (working || live) && !current && styles.shimmer)}>
            {summaryLabel}
          </span>
          {planSteps && planSteps.total > 0 && (
            <span className={styles.processSteps}>
              <Icon name="todo" size={11} />
              {tx("{done}/{total} steps")
                .replace("{done}", String(planSteps.done))
                .replace("{total}", String(planSteps.total))}
            </span>
          )}
          {added > 0 && <span className={styles.added}>+{added}</span>}
          {removed > 0 && <span className={styles.removed}>−{removed}</span>}
          {current && <span className={clsx(styles.processCurrent, styles.shimmer)}>{current}</span>}
        </summary>
      }
    >
      <div className={styles.processBody}>
        {row.entries.map(({ index, entry }) =>
          entry.type === "tool" ? (
            <ToolEntry key={index} task={task} entry={entry} />
          ) : entry.type === "thought" ? (
            <ThoughtEntry
              key={index}
              task={task}
              sessionKey={sessionKey}
              entryIndex={index}
              text={entry.text}
              took={thinking?.get(index) ?? null}
              working={busy && index === lastIndex}
              onDiagramDrawn={onDiagramDrawn}
            />
          ) : entry.type === "plan" ? (
            <PlanEntry key={index} items={entry.items} foldId={`plan:${index}`} />
          ) : null,
        )}
      </div>
    </Fold>
  );
}, sameRun);
