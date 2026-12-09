/** A message the swarm sent the agent (new posts, the plan started): a notice, not the user's words. */
import { useState } from "react";
import { useTx } from "@/platform/i18n";
import { Icon } from "@/ui";
import styles from "../Swarm.module.css";

const PREVIEW_LINES = 6;

export function SwarmNotice({ text }: { text: string }) {
  const tx = useTx();
  const lines = text.split("\n");
  const long = lines.length > PREVIEW_LINES;
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.notice} role="note" aria-label={tx("Swarm notice")}>
      <div className={styles.noticeHead}>
        <Icon name="swarm" size={12} />
        <span>{tx("Swarm")}</span>
      </div>
      <div className={styles.noticeText}>{open || !long ? text : lines.slice(0, PREVIEW_LINES).join("\n")}</div>
      {long && (
        <button type="button" className={styles.ref} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? tx("Show less") : tx("Show more")}
        </button>
      )}
    </div>
  );
}
