import type { ComposeOverride, RunConfig } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { Icon } from "@/ui";
import { composePortOverlaps } from "./composePortOverlaps";
import styles from "./Run.module.css";

/**
 * Under Published ports: the host ports another configuration of the same Compose target also
 * publishes. It compares the configurations only, and never blocks Apply or Run.
 */
export function ComposePortWarning({
  config,
  all,
  target,
}: {
  config: RunConfig;
  all: readonly RunConfig[];
  target: ComposeOverride & { id: string };
}) {
  const tx = useTx();
  const rows = composePortOverlaps(config, all, target);
  if (!rows.size) return null;
  return (
    <div className={styles.portWarning} role="status">
      {[...rows].map(([port, names]) => (
        <div key={port} className={styles.portWarningRow}>
          <Icon name="warning" size={14} />
          <span>{tx`Host port ${port} is also published by ${[...names].sort().join(", ")}.`}</span>
        </div>
      ))}
    </div>
  );
}
