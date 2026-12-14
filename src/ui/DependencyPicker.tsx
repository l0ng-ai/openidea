import { useState } from "react";
import { useTx } from "@/platform/i18n";
import { Checkbox } from "./Checkbox";
import { Icon } from "./icons";
import { Input } from "./Input";
import styles from "./DependencyPicker.module.css";

/** Grouped dependencies such as Spring starters and Quarkus extensions. */
export function DependencyPicker({
  id,
  groups,
  chosen,
  autoFocus,
  disabled,
  onChange,
}: {
  id?: string;
  groups: { name: string; items: { id: string; name: string; description: string }[] }[];
  chosen: string[];
  autoFocus?: boolean;
  disabled?: boolean;
  onChange: (value: string[]) => void;
}) {
  const tx = useTx();
  const [filter, setFilter] = useState("");
  const toggle = (dep: string) => onChange(chosen.includes(dep) ? chosen.filter((d) => d !== dep) : [...chosen, dep]);
  const names = new Map(groups.flatMap((g) => g.items.map((i) => [i.id, i.name] as const)));
  const q = filter.trim().toLowerCase();
  const shown = groups
    .map((g) => ({
      ...g,
      items: g.items.filter((i) => !q || i.name.toLowerCase().includes(q) || i.description.toLowerCase().includes(q)),
    }))
    .filter((g) => g.items.length);
  return (
    <div className={styles.dependencies}>
      {chosen.length > 0 && (
        <div className={styles.chips}>
          {chosen.map((d) => (
            <button
              key={d}
              type="button"
              disabled={disabled}
              className={styles.chip}
              onClick={() => toggle(d)}
              aria-label={tx`Remove ${names.get(d) ?? d}`}
            >
              {names.get(d) ?? d}
              <Icon name="close" size={12} />
            </button>
          ))}
        </div>
      )}
      <Input
        id={id}
        autoFocus={autoFocus}
        disabled={disabled}
        aria-label={id ? undefined : "Search"}
        value={filter}
        placeholder="Search"
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className={styles.depList}>
        {!shown.length && <div className={styles.groupLabel}>{tx("No matches")}</div>}
        {shown.map((g) => (
          <div key={g.name}>
            <div className={styles.groupLabel}>{g.name}</div>
            {g.items.map((i) => (
              <div key={i.id} className={styles.depItem} title={i.description}>
                <Checkbox
                  disabled={disabled}
                  checked={chosen.includes(i.id)}
                  onChange={() => toggle(i.id)}
                  label={i.name}
                />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
