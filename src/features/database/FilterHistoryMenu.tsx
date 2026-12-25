import type { RefObject } from "react";
import { IconButton, Popup } from "@/ui";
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
  return (
    <Popup
      open
      anchor={anchor}
      onClose={onClose}
      autoFocus={false}
      restoreFocus={false}
      role="listbox"
      aria-label={label}
      className={styles.sqlCompletion}
    >
      {entries.length === 0 ? (
        <div className={styles.historyEmpty}>{tx("No history")}</div>
      ) : (
        <>
          {entries.map((entry) => (
            <div key={entry} className={styles.historyRow}>
              <button
                type="button"
                role="option"
                aria-selected={false}
                className={styles.sqlCompletionOption}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(entry)}
              >
                <span>{entry}</span>
              </button>
              <IconButton
                icon="close"
                size="small"
                title="Remove from History"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onRemove(entry)}
              />
            </div>
          ))}
          <button
            type="button"
            className={styles.historyClear}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onClear}
          >
            {tx("Clear History")}
          </button>
        </>
      )}
    </Popup>
  );
}
