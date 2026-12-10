/** The New Task page's Swarm switch: the task coordinates a team of agents instead of doing the work alone. */
import clsx from "clsx";
import { useEffect, useState } from "react";
import { useTx } from "@/platform/i18n";
import { Icon, Select, tooltipAttrs } from "@/ui";
import { swarmAvailable } from "./swarm";
import styles from "./Composer.module.css";

export function SwarmToggle({
  on,
  onChange,
  phone = false,
}: {
  on: boolean;
  phone?: boolean;
  onChange: (on: boolean) => void;
}) {
  const tx = useTx();
  const available = useSwarmAvailable();
  const tip = available
    ? tx("Swarm: the agent leads a team of agents that work in parallel, each in its own task.")
    : tx("Swarm is unavailable for this project.");
  if (phone)
    return (
      <div className={styles.phoneRow}>
        <span>{tx("Swarm")}</span>
        <Select
          aria-label={tx("Swarm")}
          title={tip}
          variant="ghost"
          disabled={!available && !on}
          value={on ? "on" : "off"}
          options={[
            { value: "off", label: "Off" },
            { value: "on", label: "On" },
          ]}
          onChange={(v) => onChange(v === "on")}
        />
      </div>
    );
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
