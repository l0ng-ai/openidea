import { useEffect, useRef, useState } from "react";
import type { DataSource } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { IconButton, Input, Popup, SelectListbox, type SelectOption } from "@/ui";
import styles from "./Database.module.css";

/** As many as the host sends (`MAX_NAMES`). */
const MAX_NAMES = 10_000;

/** What Test Connection just signed in with. */
export interface AcceptedLogin {
  key: string;
  source: DataSource;
  password: string | null;
  sshSecret: string | null;
}

/**
 * The databases `login` sees (`null` names: they could not be read), read in the background.
 * Neither the request nor its answer outlives the login.
 */
export function useDatabaseNames(login: AcceptedLogin | null) {
  const [read, setRead] = useState<{ login: AcceptedLogin; names: string[] | null } | null>(null);
  useEffect(() => {
    if (!login) return;
    const request = nextRequestId();
    let waiting = true;
    void call(commands.dbDatabaseNames(request, login.source, login.password, login.sshSecret))
      .catch(() => null)
      .then((names) => {
        if (waiting) setRead({ login, names });
        waiting = false;
      });
    return () => {
      if (waiting) void commands.cancelRequest(request);
      waiting = false;
    };
  }, [login]);
  return login && read?.login === login ? read : null;
}

/** The Database field with a button for the names read so far. Only Alt+↓ is not the text field's own key. */
export function DatabaseField({
  value,
  onChange,
  read,
  reading,
  testing,
  onRefresh,
}: {
  value: string;
  onChange: (database: string) => void;
  read: { names: string[] | null } | null;
  reading: boolean;
  testing: boolean;
  /** Tests the connection again; undefined while the settings are incomplete. */
  onRefresh?: () => void;
}) {
  const tx = useTx();
  const field = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const names = read?.names ?? [];
  const count = names.length;
  const typed = (id: string): SelectOption => ({ value: id, label: tx`Use "${id}"`, verbatim: true, icon: "plus" });
  const listed = names.map((name): SelectOption => ({ value: name, label: name, verbatim: true }));
  const note = !read
    ? null
    : !read.names
      ? tx("Could not read the database names.")
      : !count
        ? tx("No databases found.")
        : count === MAX_NAMES
          ? tx`Showing the first ${count} databases.`
          : null;
  return (
    <>
      <div className={styles.formRow}>
        <Input
          ref={field}
          id="db-database"
          className={styles.fill}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            // The Enter that chose from the list, still held down, doesn't press OK as well.
            if (e.key === "Enter" && e.repeat) e.preventDefault();
            if (e.key !== "ArrowDown" || !e.altKey || !count) return;
            e.preventDefault();
            setOpen(true);
          }}
        />
        <IconButton
          icon="chevron-down"
          title="Show list"
          aria-haspopup="listbox"
          aria-expanded={open}
          disabled={!count && !reading}
          busy={reading}
          onClick={() => {
            field.current?.focus();
            setOpen(true);
          }}
        />
        <IconButton
          icon="refresh"
          title="Refresh databases"
          disabled={!onRefresh}
          busy={testing}
          onClick={() => onRefresh?.()}
        />
      </div>
      {note && (
        <>
          <span />
          <span className={styles.formHint} role="status">
            {note}
          </span>
        </>
      )}
      <Popup open={open && count > 0} onClose={() => setOpen(false)} anchor={field} matchWidth role="presentation">
        <SelectListbox
          aria-label="Database:"
          searchable
          value={value}
          options={value && !names.includes(value) ? [{ ...typed(value), label: value }, ...listed] : listed}
          customOption={typed}
          onChoose={(name) => {
            setOpen(false);
            onChange(name);
          }}
        />
      </Popup>
    </>
  );
}
