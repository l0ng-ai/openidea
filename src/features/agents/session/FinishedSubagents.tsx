import { useTx } from "@/platform/i18n";
import { Icon } from "@/ui";
import clsx from "clsx";
import { formatSentAt } from "../conversation";
import { subagentStatusLabel, type SubagentEntry } from "../model";
import styles from "../Session.module.css";
import { SubagentStatusIcon } from "./toolEntries";

type Props = { agents: SubagentEntry[]; onOpen: (id: string) => void; onFocusedRowDetach?: (id: string) => void };

export function FinishedSubagentList({ agents, onOpen, onFocusedRowDetach }: Props) {
  const tx = useTx();
  return agents.map((agent) => {
    const type = agent.title || tx("Subagent");
    return (
      <button
        ref={(el) => {
          if (el)
            return () => {
              // After removal, activeElement no longer identifies the row that held focus.
              if (el === document.activeElement) onFocusedRowDetach?.(agent.id);
            };
        }}
        data-finished-subagent={agent.id}
        key={agent.id}
        type="button"
        className={styles.finishedRow}
        title={[agent.description, type, tx(subagentStatusLabel(agent.status))].filter(Boolean).join(" · ")}
        onClick={() => onOpen(agent.id)}
      >
        <SubagentStatusIcon status={agent.status} />
        <span className={styles.finishedDescription}>{agent.description || type}</span>
        {agent.description && <span className={styles.finishedType}>{type}</span>}
        {agent.endedMs != null && <span className={styles.finishedTime}>{formatSentAt(agent.endedMs)}</span>}
      </button>
    );
  });
}

export function FinishedSubagents({
  agents,
  onOpen,
  onFocusedRowDetach,
  expanded,
  onToggle,
}: Props & { expanded: boolean; onToggle: () => void }) {
  const tx = useTx();
  const label = tx("Subagents · {count} finished").replace("{count}", String(agents.length));
  return (
    <>
      <div className={styles.activityStrip}>
        <button
          type="button"
          className={styles.activityChip}
          title={label}
          data-finished-subagents=""
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <Icon
            name="chevron-right"
            size={11}
            className={clsx(styles.activityChevron, expanded && styles.activityChevronOpen)}
          />
          <Icon name="toolwindow-agents" size={12} />
          <span className={styles.activityChipText}>{label}</span>
        </button>
      </div>
      {expanded && (
        <div className={styles.activityDrawer}>
          <FinishedSubagentList agents={agents} onOpen={onOpen} onFocusedRowDetach={onFocusedRowDetach} />
        </div>
      )}
    </>
  );
}
