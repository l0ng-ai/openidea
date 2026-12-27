import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { tx } from "@/platform/i18n";
import { T } from "@/ui";
import styles from "../Session.module.css";
import { backgroundOutput } from "../store";
import { ToolOutput } from "./toolEntries";

const POLL_MS = 1000;
/** Characters kept while the output grows, about what the backend returns at first. */
const MAX_CHARS = 128 * 1024;

/** What background task `id` has printed, followed while it runs. */
export function BackgroundOutput({ task, id, running }: { task: string; id: string; running: boolean }) {
  const [text, setText] = useState("");
  const [state, setState] = useState<"loading" | "read" | "unavailable">("loading");
  const box = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);

  useEffect(() => {
    let closed = false;
    let timer: number | undefined;
    let from: number | null = null;
    const read = async () => {
      try {
        const next = await backgroundOutput(task, id, from);
        if (closed) return;
        from = next.end;
        setText((shown) => (next.reset ? next.text : shown + next.text).slice(-MAX_CHARS));
        setState("read");
      } catch {
        if (closed) return;
        setState("unavailable");
      }
      // The agent can name the file, and create it, a moment after it reports the task.
      if (running) timer = window.setTimeout(() => void read(), POLL_MS);
    };
    void read();
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [task, id, running]);

  useLayoutEffect(() => {
    if (box.current && atEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);

  if (state === "loading") return null;
  if (state === "unavailable" && !text)
    return (
      <div className={styles.backgroundNote}>
        <T>The output isn't available</T>
      </div>
    );
  if (!text) return <div className={styles.backgroundNote}>{running ? tx("No output yet") : tx("No output")}</div>;
  return (
    <pre
      ref={box}
      className={styles.backgroundOutput}
      tabIndex={0}
      aria-label={tx("Output")}
      onScroll={(e) => {
        const { scrollHeight, scrollTop, clientHeight } = e.currentTarget;
        atEnd.current = scrollHeight - scrollTop - clientHeight < 8;
      }}
    >
      <ToolOutput text={text} />
    </pre>
  );
}
