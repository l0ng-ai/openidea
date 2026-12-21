import { useEffect, useState } from "react";
import type { NotebookCell } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { Icon, Spinner } from "@/ui";
import { object, own } from "./outputs";
import styles from "./Notebook.module.css";

/** `45ms`, `2.35s`, `1m 23.45s`, `2h 5m 3s`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.floor(ms)}ms`;
  // Whole hundredths first, so that 59.999s reads `1m 0.00s`, never `60.00s`.
  const hundredths = Math.round(ms / 10);
  const minutes = Math.floor(hundredths / 6000);
  const seconds = (hundredths % 6000) / 100;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${Math.floor(seconds)}s`;
  return minutes ? `${minutes}m ${seconds.toFixed(2)}s` : `${seconds.toFixed(2)}s`;
}

/** The live timer: `00:12`, `1:02:03`. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  const clock = `${two(Math.floor(total / 60) % 60)}:${two(total % 60)}`;
  return hours ? `${hours}:${clock}` : clock;
}

/**
 * The last run recorded in the cell's nbformat `metadata.execution`, whichever Jupyter tool
 * wrote it. Null for a run that never got its reply, or times that make no sense.
 */
export function lastRun(metadata: unknown): { duration: number; ended: Date; reply: unknown } | null {
  const execution = own(metadata, "execution");
  const time = (key: string) => {
    const value = own(execution, key);
    return typeof value === "string" ? Date.parse(value) : NaN;
  };
  const busy = time("iopub.status.busy");
  const start = Number.isNaN(busy) ? time("iopub.execute_input") : busy;
  const end = time("shell.execute_reply");
  const reply = own(execution, "shell.execute_reply");
  return end >= start ? { duration: end - start, ended: new Date(end), reply } : null;
}

function Elapsed({ since }: { since: number }) {
  const tx = useTx();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, []);
  return <>{tx`Running: ${formatClock(now - since)}`}</>;
}

/** Under a code cell's source: waiting, running, or how long its last run took. */
export function CellTiming({
  cell,
  since,
  queued,
  reply,
}: {
  cell: NotebookCell;
  since: number | null;
  queued: boolean;
  /** The reply status this session saw, if it saw one. */
  reply?: { date: unknown; ok: boolean };
}) {
  const tx = useTx();
  if (since !== null)
    return (
      <div className={styles.timing}>
        <Spinner size={12} />
        <Elapsed since={since} />
      </div>
    );
  if (queued)
    return (
      <div className={styles.timing}>
        <Icon name="clock" size={12} />
        {tx("Queued")}
      </div>
    );
  const run = lastRun(cell.metadata);
  if (!run) return null;
  // A saved notebook can show that a run failed, never that it succeeded: then no icon.
  const seen = reply?.date === run.reply ? reply : undefined;
  const failed = seen?.ok === false || cell.outputs.some((output) => object(output).output_type === "error");
  const ended = run.ended.toLocaleString();
  return (
    <div className={styles.timing} title={failed ? tx`Failed at ${ended}` : tx`Executed at ${ended}`}>
      {(failed || seen) && (
        <Icon name={failed ? "error" : "success"} size={12} label={tx(failed ? "Failed" : "Succeeded")} />
      )}
      {formatDuration(run.duration)}
    </div>
  );
}
