import { useRef, type KeyboardEvent, type RefObject } from "react";
import { IconButton, Popup, listNavigate, pointerRests } from "@/ui";
import { tx } from "@/platform/i18n";
import styles from "./Database.module.css";

/** Dropdown of one table's recent WHERE filters or ORDER BY expressions. */
export function FilterHistoryMenu({
  anchor,
  label,
  entries,
  onPick,
  onRemove,
  onClear,
  onClose,
}: {
  anchor: RefObject<HTMLElement | null>;
  label: string;
  entries: readonly string[];
  onPick: (entry: string) => void;
  onRemove: (entry: string) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[role=option]"));
    const active = options.findIndex((option) => option.parentElement!.contains(event.target as Node));
    const next = listNavigate(event.key, { items: options, active });
    if (next === null) return;
    event.preventDefault();
    options[next]?.focus();
  };
  return (
    <Popup
      open
      anchor={anchor}
      onClose={onClose}
      trapFocus
      role="listbox"
      aria-label={label}
      className={styles.sqlCompletion}
    >
      {entries.length === 0 ? (
        <div className={styles.historyEmpty}>{tx("No history")}</div>
      ) : (
        <div ref={list} tabIndex={-1} onKeyDown={moveFocus}>
          {entries.map((entry) => (
            <div key={entry} className={styles.historyRow}>
              <button
                type="button"
                role="option"
                aria-selected={false}
                className={styles.sqlCompletionOption}
                onPointerMove={(e) => !pointerRests(e) && e.currentTarget.focus({ preventScroll: true })}
                onClick={() => onPick(entry)}
              >
                <span>{entry}</span>
              </button>
              <IconButton
                icon="close"
                size="small"
                title="Remove from History"
                onClick={() => {
                  // The focused row goes away: the arrow keys go on from the list.
                  list.current?.focus();
                  onRemove(entry);
                }}
              />
            </div>
          ))}
          <button type="button" className={styles.historyClear} onClick={onClear}>
            {tx("Clear History")}
          </button>
        </div>
      )}
    </Popup>
  );
}
