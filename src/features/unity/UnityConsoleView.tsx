import { useEffect, useRef } from "react";
import clsx from "clsx";
import { openTarget } from "@/features/run/navigate";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import type { UnityConsoleEntry } from "@/platform/ipc";
import { IconButton, Toolbar } from "@/ui";
import { clearUnityConsole, consoleEntryKey, useUnityConsole } from "./console";
import { useUnityPipeline } from "./store";
import styles from "./UnityConsole.module.css";

function relativePath(path: string, root: string | null): string {
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

function entryTime(timestamp: string | null): string {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  return date.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** Tool window for the running Unity Editor's Console output and stack frames. */
export function UnityConsoleView() {
  const tx = useTx();
  const entries = useUnityConsole((s) => s.entries);
  const pipeline = useUnityPipeline((s) => s.state);
  const root = useProject((s) => s.project?.root ?? null);
  const scroller = useRef<HTMLDivElement>(null);
  const connected = pipeline.kind === "connected";

  useEffect(() => {
    const pane = scroller.current;
    if (pane) pane.scrollTop = pane.scrollHeight;
  }, [entries]);

  const jump = (entry: UnityConsoleEntry) => {
    if (!entry.location) return;
    void openTarget(
      {
        path: entry.location.file,
        line: entry.location.line,
        col: entry.location.column,
        resolve: "path",
      },
      root ?? "",
      true,
    );
  };

  const levelLabel = (entry: UnityConsoleEntry) =>
    entry.level === "error" ? tx("Error") : entry.level === "warning" ? tx("Warning") : tx("Log");

  return (
    <div className={styles.pane}>
      <Toolbar className={styles.toolbar} aria-label={tx("Unity Console")}>
        <span className={styles.count}>{entries.length}</span>
        <span className={styles.separator} />
        <IconButton
          icon="trash"
          size="small"
          iconSize={16}
          title={tx("Clear")}
          disabled={!entries.length}
          onClick={clearUnityConsole}
        />
      </Toolbar>
      <div ref={scroller} className={styles.log} role="log" aria-label={tx("Unity Console output")} tabIndex={0}>
        {entries.length ? (
          entries.map((entry) => (
            <div
              key={consoleEntryKey(entry)}
              className={clsx(styles.row, styles[entry.level])}
              data-level={entry.level}
            >
              <span className={styles.time}>{entryTime(entry.timestamp)}</span>
              <span className={styles.level}>{levelLabel(entry)}</span>
              <div className={styles.body}>
                <div className={styles.message}>{entry.message}</div>
                {entry.location && (
                  <button type="button" className={styles.location} onClick={() => jump(entry)}>
                    {`${relativePath(entry.location.file, root)}:${entry.location.line}:${entry.location.column}`}
                  </button>
                )}
                {entry.stackTrace && <pre className={styles.stack}>{entry.stackTrace}</pre>}
              </div>
            </div>
          ))
        ) : (
          <div className={styles.empty}>
            {connected ? tx("Waiting for Unity Console output…") : tx("Open this project in the Unity Editor")}
          </div>
        )}
      </div>
    </div>
  );
}
