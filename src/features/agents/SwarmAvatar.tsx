import type { CSSProperties } from "react";
import { Icon } from "@/ui";
import styles from "./Swarm.module.css";

const colors = ["blue", "green", "orange", "rose", "violet", "yellow"];
export function SwarmAvatar({ name }: { name: string }) {
  const hash = Array.from(name).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
  const color = name === "coordinator" ? "orange" : colors[hash % colors.length];
  const parts = name.split("-").filter(Boolean);
  const initials = parts.length > 1 ? parts[0]![0]! + parts[parts.length - 1]![0]! : name.slice(0, 2);
  return (
    <span
      className={styles.avatar}
      style={{ "--member-color": "var(--file-color-" + color + ")" } as CSSProperties}
      aria-hidden="true"
    >
      {name === "coordinator" ? <Icon name="swarm" size={15} /> : initials.toUpperCase()}
    </span>
  );
}
