import { useEffect, useState } from "react";
import type { AgentSessionPreviewLine } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { EmptyState, Spinner } from "@/ui";
import { useAgentSettings } from "@/platform/agentSettings";
import styles from "./SessionPreview.module.css";

/** The role label shown beside each preview line. */
function roleLabel(role: AgentSessionPreviewLine["role"]): string {
  if (role === "user") return tx("You");
  if (role === "tool") return tx("Tool");
  return tx("Agent");
}

/**
 * The latest lines of a past session, as plain text. A local read: no agent spawn, no
 * ACP session load. Shared by the desktop task-row popup and the phone's preview page.
 */
export function SessionPreview({ task, className }: { task: string; className?: string }) {
  const previewLines = useAgentSettings().previewLines;
  const [loaded, setLoaded] = useState<AgentSessionPreviewLine[] | string | null>(null);

  useEffect(() => {
    let cancelled = false;
    call(commands.agentSessionPreview(task, previewLines))
      .then((preview) => {
        if (!cancelled) setLoaded(preview.lines);
      })
      .catch((e: unknown) => {
        if (!cancelled) setLoaded(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [task, previewLines]);

  if (loaded === null)
    return (
      <div className={styles.loading}>
        <Spinner />
      </div>
    );
  if (typeof loaded === "string") return <EmptyState title={tx("Cannot load session preview")}>{loaded}</EmptyState>;
  if (!loaded.length) return <EmptyState title={tx("No messages in this session")} />;
  return (
    <ul className={className} data-testid="session-preview">
      {loaded.map((line) => (
        <li key={`${line.role}:${line.text}`} className={styles.line}>
          <span className={styles.role} data-role={line.role}>
            {roleLabel(line.role)}
          </span>
          <span className={styles.text}>{line.text}</span>
        </li>
      ))}
    </ul>
  );
}
