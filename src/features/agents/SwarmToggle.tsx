/** The New Task page's Swarm switch: the task coordinates a team of agents instead of doing the work alone. */
import clsx from "clsx";
import { useEffect, useState } from "react";
import { useTx } from "@/platform/i18n";
import { Icon, tooltipAttrs } from "@/ui";
import { swarmAvailable } from "./swarm";
import styles from "./Composer.module.css";

export function SwarmToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  const tx = useTx();
  const available = useSwarmAvailable();
  const tip = available
    ? tx("Swarm: the agent plans a team that works in parallel, each member in its own task. Uses more of your quota.")
    : tx("A swarm needs the built-in MCP server: turn it on in Settings › Agents › MCP › IDE Server.");
  return (
    <button
      type="button"
      className={clsx(styles.chip, on && styles.chipActive)}
      aria-pressed={on}
      disabled={!available && !on}
      onClick={() => onChange(!on)}
      {...tooltipAttrs(tip)}
    >
      <Icon name="swarm" size={14} />
      <span className={styles.chipValue}>{tx("Swarm")}</span>
    </button>
  );
}

function useSwarmAvailable(): boolean {
  const [available, setAvailable] = useState(true);
  useEffect(() => {
    let live = true;
    const check = () => void swarmAvailable().then((v) => live && setAvailable(v));
    check();
    window.addEventListener("focus", check);
    return () => {
      live = false;
      window.removeEventListener("focus", check);
    };
  }, []);
  return available;
}
