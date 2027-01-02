import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconButton, Input, pointerRests, Popup, T } from "@/ui";
import { useTx } from "@/platform/i18n";
import { loadSystemFonts, useSystemFonts } from "@/platform/systemFonts";
import styles from "./FontPicker.module.css";

/** Editable family name, not a CSS list. Search never restricts manual input. */
export function FontPicker({
  value,
  onChange,
  label,
  id,
  disabled,
  monoOnly = false,
  allowEmpty = false,
  defaultFamily,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  id?: string;
  disabled?: boolean;
  monoOnly?: boolean;
  allowEmpty?: boolean;
  /** The family used when nothing is chosen: the placeholder of an empty field, marked in the list. */
  defaultFamily?: string;
}) {
  const tx = useTx();
  const { fonts, status } = useSystemFonts(!disabled);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{ source: string; text: string } | null>(null);
  const [picked, setActive] = useState<number | null>(null);
  const text = draft?.source === value ? draft.text : value;
  const query = draft?.source === value ? text.trim().toLocaleLowerCase() : "";
  const suggestions = useMemo(
    () =>
      open && !disabled
        ? fonts.filter((f) => (!monoOnly || f.monospaced) && f.name.toLocaleLowerCase().includes(query))
        : [],
    [open, disabled, fonts, monoOnly, query],
  );
  const trimmed = value.trim();
  const known = useMemo(
    () =>
      status === "ready" && trimmed
        ? fonts.some((f) => f.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase())
        : true,
    [status, trimmed, fonts],
  );
  // Opening the list shows the current family selected, as a combo box does.
  const current = trimmed.toLocaleLowerCase();
  const currentIndex = query ? -1 : suggestions.findIndex((f) => f.name.toLocaleLowerCase() === current);
  const active = picked ?? currentIndex;
  useLayoutEffect(() => {
    if (currentIndex >= 0) document.getElementById(`${listId}-${currentIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [currentIndex, listId]);
  const ensureLoaded = () => {
    if (status === "idle") void loadSystemFonts();
  };
  const message =
    status === "loading"
      ? "Loading system fonts…"
      : status === "empty"
        ? "No system fonts were returned. Bundled fonts and manual input are available."
        : value && !known && status === "ready"
          ? "This name was not found on this desktop. The saved preference is kept."
          : "Type a family name or search installed fonts.";
  const choose = (name: string) => {
    onChange(name);
    setDraft(null);
    setOpen(false);
    setActive(null);
  };
  return (
    <span className={styles.picker}>
      <span className={styles.controls}>
        <Input
          ref={input}
          id={id}
          role="combobox"
          aria-label={label}
          aria-autocomplete="list"
          aria-expanded={open && !disabled}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && active >= 0 && suggestions[active] ? `${listId}-${active}` : undefined}
          aria-describedby={`${listId}-status`}
          value={text}
          disabled={disabled}
          placeholder={defaultFamily ?? (allowEmpty ? "None" : undefined)}
          onFocus={() => {
            ensureLoaded();
            setOpen(true);
            setActive(null);
          }}
          onClick={() => {
            ensureLoaded();
            setOpen(true);
          }}
          onBlur={() => {
            setOpen(false);
            setDraft(null);
          }}
          onChange={(e) => {
            ensureLoaded();
            const next = e.target.value;
            const valid = allowEmpty || !!next.trim();
            setDraft({ source: valid ? next : value, text: next });
            if (valid) onChange(next);
            setActive(null);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              ensureLoaded();
              setOpen(true);
              const next = Math.max(0, Math.min(suggestions.length - 1, active + (e.key === "ArrowDown" ? 1 : -1)));
              setActive(next);
              document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
            } else if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              if (open && active >= 0 && suggestions[active]) choose(suggestions[active].name);
              else if (allowEmpty || text.trim()) choose(text.trim());
            } else if (e.key === "Escape" && open) {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            }
          }}
        />
        <IconButton
          icon="refresh"
          disabled={disabled || status === "loading"}
          onClick={() => void loadSystemFonts(true)}
          title={tx("Refresh system fonts")}
        />
      </span>
      <span id={`${listId}-status`} className={styles.hint} role="status">
        {tx(message)}
      </span>
      <Popup
        open={open && !disabled}
        anchor={input}
        onClose={() => setOpen(false)}
        autoFocus={false}
        restoreFocus={false}
        matchWidth
        role="presentation"
      >
        <div
          id={listId}
          role="listbox"
          aria-label={tx(label)}
          className={styles.list}
          onMouseDown={(e) => e.preventDefault()}
        >
          {suggestions.map((font, index) => (
            <div
              key={font.name}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={active === index}
              className={styles.option}
              onMouseMove={(e) => !pointerRests(e) && setActive(index)}
              onClick={() => choose(font.name)}
            >
              <span>{font.name}</span>
              <span className={styles.hint}>
                {tx(
                  defaultFamily && font.name.toLocaleLowerCase() === defaultFamily.toLocaleLowerCase()
                    ? "Default"
                    : font.name === "JetBrains Mono" || font.name === "Inter"
                      ? "Bundled"
                      : font.monospaced
                        ? "Monospaced"
                        : "Proportional",
                )}
              </span>
            </div>
          ))}
          {!suggestions.length && (
            <span className={styles.hint}>
              <T>No matching fonts. Enter a family name manually.</T>
            </span>
          )}
        </div>
      </Popup>
    </span>
  );
}
