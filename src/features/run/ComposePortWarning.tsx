import { useId, useRef, useState } from "react";
import type { ComposeOverride, RunConfig } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { IconButton, Popup } from "@/ui";
import { composePortOverlaps } from "./composePortOverlaps";
import styles from "./Run.module.css";

export function ComposePortWarning({
  config,
  all,
  target,
}: {
  config: RunConfig;
  all: readonly RunConfig[];
  target: ComposeOverride & { id: string };
}) {
  const rows = composePortOverlaps(config, all, target);
  return rows.size ? <Warning rows={rows} /> : null;
}

function Warning({ rows }: { rows: Map<string, Set<string>> }) {
  const tx = useTx();
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const description = (
    <div id={id} className={styles.portWarningDetails}>
      <strong>{tx("Overlapping host ports")}</strong>
      {[...rows].map(([port, names]) => (
        <div key={port}>
          <strong>{port}</strong> · {tx`Also configured in ${[...names].sort().join(", ")}.`}
        </div>
      ))}
      <span>{tx("This compares configurations only, not ports in use.")}</span>
    </div>
  );
  return (
    <div
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        if (document.activeElement !== anchor.current) setOpen(false);
      }}
    >
      <IconButton
        ref={anchor}
        size="small"
        icon="warning"
        aria-label="Overlapping host ports"
        data-tooltip={undefined}
        aria-describedby={id}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
      />
      {open ? (
        <Popup
          anchor={anchor}
          open
          placement="bottom-end"
          offset={0}
          role="tooltip"
          autoFocus={false}
          restoreFocus={false}
          onClose={() => setOpen(false)}
        >
          {description}
        </Popup>
      ) : (
        <div hidden>{description}</div>
      )}
    </div>
  );
}
