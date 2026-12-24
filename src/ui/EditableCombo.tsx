import { useId, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { Icon } from "./icons";
import { Input } from "./Input";
import { Popup } from "./Popup";
import { SelectListbox, type SelectOption } from "./Select";
import { isImeKey } from "@/platform/ime";
import { tx } from "@/platform/i18n";
import styles from "./EditableCombo.module.css";

/**
 * A text field with a list of suggestions (an editable combo box), for paths: Enter, blur or a
 * paste commits the typed text (trimmed; empty is the empty choice), Escape restores the
 * committed one, ↑ / ↓ and the chevron open the list. With `liveEdit` (a form staged until
 * Apply) every edit is reported as typed instead, and Enter calls `onEnter` when given.
 */
export function EditableCombo({
  id,
  value,
  options,
  onChange,
  placeholder,
  invalid = false,
  disabled = false,
  liveEdit = false,
  autoFocus = false,
  onEnter,
  className,
  ...aria
}: {
  id?: string;
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  invalid?: boolean;
  disabled?: boolean;
  liveEdit?: boolean;
  /** Focused when its dialog opens. */
  autoFocus?: boolean;
  onEnter?: () => void;
  className?: string;
  "aria-label"?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const listId = useId();
  const pasted = useRef(false);
  const commit = (text: string | null) => {
    setDraft(null);
    const next = text?.trim();
    if (next !== undefined && next !== value) onChange(next);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e.nativeEvent)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      commit(draft);
      // Not for the Enter that chose from the list, still held down.
      if (!e.repeat) onEnter?.();
    } else if (e.key === "Escape" && draft !== null) {
      // Only an edit is undone here; an untouched field lets Escape close the dialog.
      e.preventDefault();
      e.stopPropagation();
      setDraft(null);
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey) {
      e.preventDefault();
      commit(draft);
      setOpen(options.length > 0);
    }
  };
  return (
    <span ref={anchor} className={clsx(styles.combo, className)}>
      <Input
        id={id}
        mono
        className={styles.input}
        invalid={invalid}
        disabled={disabled}
        data-autofocus={autoFocus ? "" : undefined}
        value={draft ?? value}
        placeholder={placeholder}
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-autocomplete="none"
        aria-label={aria["aria-label"]}
        onChange={(e) => {
          if (liveEdit) onChange(e.target.value);
          else if (pasted.current) {
            pasted.current = false;
            commit(e.target.value);
          } else setDraft(e.target.value);
        }}
        onPaste={() => (pasted.current = true)}
        onBlur={() => !open && commit(draft)}
        onKeyDown={onKeyDown}
      />
      <button
        type="button"
        tabIndex={-1}
        className={styles.arrow}
        disabled={disabled}
        aria-label={tx("Show list")}
        // Keeps focus (and the draft) in the text field.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (!open) commit(draft);
          setOpen(!open && options.length > 0);
        }}
      >
        <Icon name="chevron-down" size={14} />
      </button>
      <Popup
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        matchWidth
        role="presentation"
        className={styles.popup}
      >
        <SelectListbox
          id={listId}
          value={value}
          options={options}
          aria-label={aria["aria-label"]}
          onChoose={(v) => {
            setOpen(false);
            onChange(v);
          }}
        />
      </Popup>
    </span>
  );
}
