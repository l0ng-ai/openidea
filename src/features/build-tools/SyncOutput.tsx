import { writeClipboardText } from "@/platform/clipboard";
import { useTx } from "@/platform/i18n";
import { Button, T } from "@/ui";
import { OutputConsole } from "@/ui/OutputConsole";
import { setSyncLogOpen, useSyncLog, type SyncLogKey } from "./syncLog";
import styles from "./BuildTools.module.css";

/** Subscribe to incoming lines only while the console is visible. */
export function SyncOutput({ tool }: { tool: SyncLogKey }) {
  const tx = useTx();
  const available = useSyncLog((s) => !!s.logs[tool]);
  const log = useSyncLog((s) => (s.open[tool] ? s.logs[tool] : undefined));
  if (!available) return null;
  return (
    <div className={log ? styles.syncLog : undefined}>
      <div className={styles.banner}>
        <span className={styles.bannerText}>
          <T>Sync Output</T>
        </span>
        {log && (
          <Button
            size="small"
            variant="ghost"
            onClick={() => void writeClipboardText(log.lines.map((l) => l.text).join("\n"))}
          >
            Copy
          </Button>
        )}
        <Button size="small" variant="ghost" aria-expanded={!!log} onClick={() => setSyncLogOpen(tool, !log)}>
          {log ? "Hide Output" : "Show Output"}
        </Button>
      </div>
      {log && log.dropped > 0 && (
        <div className={styles.banner}>{tx`${log.dropped.toLocaleString()} earlier lines were discarded`}</div>
      )}
      {log && <OutputConsole label={tx("Sync Output")} lines={log.lines} />}
    </div>
  );
}
