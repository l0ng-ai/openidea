import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { List, Popup, SearchField, listNavigate, T } from "@/ui";
import styles from "./ScratchChooser.module.css";

const isDivider = (row: unknown) => row === null;

/** A searchable list under a title, centred near the top of the window. A null row is a divider. */
export function ChooserPopup<R>({
  title,
  placeholder,
  listLabel,
  emptyText,
  rowsFor,
  getKey,
  onPick,
  onClose,
  renderRow,
}: {
  title: string;
  placeholder: string;
  listLabel: string;
  emptyText: string;
  /** Rows for the typed filter; memoized on this function. */
  rowsFor: (filter: string) => readonly (R | null)[];
  getKey: (row: R) => string;
  onPick: (row: R) => void;
  onClose: () => void;
  renderRow: (row: R) => ReactNode;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState(0);
  const rows = useMemo(() => rowsFor(filter), [rowsFor, filter]);
  const current = Math.min(active, rows.length - 1);
  const anchor = useMemo(
    () => ({ getBoundingClientRect: () => new DOMRect(window.innerWidth / 2, window.innerHeight / 5, 0, 0) }),
    [],
  );

  const pick = (row: R | null | undefined) => {
    if (!row) return;
    onClose();
    onPick(row);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    const next = listNavigate(e.key === "Home" || e.key === "End" ? "" : e.key, {
      items: rows,
      active: current,
      isSection: isDivider,
      wrap: true,
    });
    if (next !== null) {
      e.preventDefault();
      setActive(next);
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(rows[current]);
    }
  };

  return (
    <Popup
      open
      anchor={anchor}
      placement="bottom"
      onClose={onClose}
      role="dialog"
      aria-label={title}
      className={styles.popup}
    >
      <div className={styles.body}>
        <div className={styles.header}>
          <T>{title}</T>
        </div>
        <SearchField
          ref={inputRef}
          variant="bare"
          data-autofocus
          value={filter}
          placeholder={placeholder}
          aria-label={placeholder}
          aria-controls={listId}
          aria-activedescendant={rows[current] ? `${listId}-${current}` : undefined}
          className={styles.search}
          onChange={(value) => {
            setFilter(value);
            setActive(0);
            inputRef.current?.focus();
          }}
          onKeyDown={onKeyDown}
        />
        <List
          id={listId}
          items={rows}
          getKey={(r) => (r ? `row:${getKey(r)}` : "divider")}
          activeIndex={current}
          onActiveChange={setActive}
          onActivate={pick}
          isSection={isDivider}
          sectionHeight={8}
          renderSection={() => <span role="separator" className={styles.divider} />}
          focusable={false}
          hoverSelects
          className={styles.list}
          aria-label={listLabel}
          empty={
            <div className={styles.empty}>
              <T>{emptyText}</T>
            </div>
          }
          renderItem={(r, state) =>
            r && <div className={clsx(styles.row, state.active && styles.active)}>{renderRow(r)}</div>
          }
        />
      </div>
    </Popup>
  );
}
