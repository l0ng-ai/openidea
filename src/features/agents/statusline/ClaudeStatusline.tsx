import { useMemo } from "react";
import type { AgentTask } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { spanStyle } from "@/ui/ansi";
import { tooltipAttrs } from "@/ui/Tooltip";
import { statusLineSegments } from "./segments";
import { useClaudeStatusline } from "./useClaudeStatusline";
import styles from "./ClaudeStatusline.module.css";

export function ClaudeStatusline({ task }: { task: AgentTask }) {
  const tx = useTx();
  const { text } = useClaudeStatusline(task);
  const line = useMemo(() => (text ? statusLineSegments(text) : null), [text]);
  if (!line?.plain) return null;
  return (
    <div
      className={styles.line}
      role="group"
      aria-label={tx("Claude Code status line")}
      {...tooltipAttrs(line.plain, undefined, true)}
    >
      {line.segments.map((span, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- ANSI spans follow their order in the output.
        <span key={index} style={spanStyle(span)}>
          {span.text}
        </span>
      ))}
    </div>
  );
}
