/** The "Define" link and grouped checkbox picker for a live template's contexts. */
import { useId, useRef, useState } from "react";
import { Checkbox, Input, Popup, T } from "@/ui";
import { useTx } from "@/platform/i18n";
import { CONTEXT_GROUPS, contextLabel, customContexts, isKnownContext } from "../live/contexts";
import styles from "./Settings.module.css";

export function ContextPicker({
  contexts,
  onChange,
  disabled,
}: {
  contexts: readonly string[];
  onChange: (contexts: string[]) => void;
  disabled?: boolean;
}) {
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const anchorRef = useRef<HTMLButtonElement>(null);
  const customId = useId();
  const custom = customContexts(contexts);
  const summary = contexts.map((id) => contextLabel(id, tx)).join(", ");

  const toggle = (id: string, checked: boolean) => {
    const next = contexts.filter((c) => c !== id);
    if (checked) next.push(id);
    onChange(next);
  };

  const changeCustom = (value: string) => {
    setDraft(value);
    const next = contexts.filter(isKnownContext);
    for (const token of value.split(/[,\s]+/).filter(Boolean)) {
      if (!isKnownContext(token) && !next.includes(token)) next.push(token);
    }
    onChange(next);
  };

  return (
    <div className={styles.contextRow}>
      <span className={styles.contextSummary} title={summary}>
        {summary || <T>No contexts</T>}
      </span>
      <button
        ref={anchorRef}
        type="button"
        className={styles.defineLink}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (open) {
            setOpen(false);
            return;
          }
          setDraft(custom.join(", "));
          setOpen(true);
        }}
      >
        <T>Define</T>
      </button>
      {open && !disabled && (
        <Popup
          open
          anchor={anchorRef}
          placement="bottom-end"
          onClose={() => setOpen(false)}
          role="dialog"
          aria-label={tx("Contexts")}
          trapFocus
          className={styles.contextPopup}
        >
          <div className={styles.contextGroups}>
            {CONTEXT_GROUPS.map((group) => (
              <div key={group.id} role="group" aria-label={tx(group.label)} className={styles.contextGroup}>
                <div className={styles.contextGroupTitle}>
                  <T>{group.label}</T>
                </div>
                <div className={styles.contextGroupOptions}>
                  {group.options.map((option) => (
                    <Checkbox
                      key={option.id}
                      checked={contexts.includes(option.id)}
                      label={option.label}
                      onChange={(checked) => toggle(option.id, checked)}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
          <div className={styles.contextCustom}>
            <label htmlFor={customId} className={styles.contextGroupTitle}>
              <T>Custom contexts</T>
            </label>
            <Input
              id={customId}
              mono
              value={draft}
              placeholder="plugin or feature ids"
              onChange={(e) => changeCustom(e.target.value)}
            />
            <div className={styles.hint}>
              <T>For plugin and feature contexts, comma-separated.</T>
            </div>
          </div>
        </Popup>
      )}
    </div>
  );
}
