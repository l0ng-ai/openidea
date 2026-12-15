import { useLayoutEffect, useRef } from "react";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { Button, T } from "@/ui";
import { setSyncLogOpen, useSyncLog, type SyncLogKey } from "./syncLog";
import styles from "./BuildTools.module.css";

/** The build tool's output of the last reload: a row to show it, and the output itself once opened. */
export function SyncOutput({ tool }: { tool: SyncLogKey }) {
  const log = useSyncLog((s) => s.logs[tool]);
  const open = useSyncLog((s) => !!s.open[tool]);
  const text = useRef<HTMLPreElement>(null);
  // Follows the end of a reload's output, unless the reader scrolled up from it.
  const following = useRef(true);
  const lines = log?.lines.length ?? 0;
  useLayoutEffect(() => {
    const node = text.current;
    if (node && following.current) node.scrollTop = node.scrollHeight;
  }, [lines, open]);
  if (!log) return null;
  const toggle = (
    <Button size="small" variant="ghost" onClick={() => setSyncLogOpen(tool, !open)}>
      {open ? "Hide Output" : "Show Output"}
    </Button>
  );
  if (!open)
    return (
      <div className={styles.banner}>
        <span className={styles.bannerText}>
          <T>Sync Output</T>
        </span>
        {toggle}
      </div>
    );
  return (
    <div className={styles.syncLog}>
      <div className={styles.banner}>
        <span className={styles.bannerText}>
          <T>Sync Output</T>
        </span>
        <Button size="small" variant="ghost" onClick={() => void writeClipboardText(log.lines.join("\n"))}>
          Copy
        </Button>
        {toggle}
      </div>
      <pre
        ref={text}
        className={styles.syncLogText}
        tabIndex={0}
        aria-label={tx("Sync Output")}
        onScroll={(e) => {
          const n = e.currentTarget;
          following.current = n.scrollHeight - n.scrollTop - n.clientHeight < 24;
        }}
      >
        {log.lines.join("\n")}
      </pre>
    </div>
  );
}
