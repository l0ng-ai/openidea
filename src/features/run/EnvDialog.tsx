import { readClipboardPlainText, writeClipboardText } from "@/platform/clipboard";
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import clsx from "clsx";
import { commands, isTauri, type RunConfig } from "@/platform/ipc";
import { useTx, useTxTemplate } from "@/platform/i18n";
import { hasPrimaryModifier } from "@/platform/keymap";
import { Checkbox, Dialog, IconButton, Input, selectedRows, selectRow, T, type RowSelection } from "@/ui";
import { envLine, parsePastedEnv } from "./configs";
import styles from "./Run.module.css";

export interface EnvRow {
  key: string;
  value: string;
}

export const envRows = (env: RunConfig["env"]): EnvRow[] => Object.entries(env).map(([key, value]) => ({ key, value }));

/** Env map from table rows; blank rows are ignored. */
export function envFromRows(rows: readonly EnvRow[]): { env: RunConfig["env"]; error?: string } {
  const env: RunConfig["env"] = {};
  for (const r of rows) {
    const key = r.key.trim();
    if (!key && !r.value) continue;
    if (!key) return { env, error: "Environment variable names can't be empty" };
    if (key in env) return { env, error: `Duplicate environment variable: ${key}` };
    env[key] = r.value;
  }
  return { env };
}

/** Rows as `NAME=value` lines (what Copy puts on the clipboard). */
export const rowsText = (rows: readonly EnvRow[]) => rows.map((r) => envLine(r.key, r.value)).join("\n");

/** Pasted variables replace rows with the same name and are appended otherwise. */
export function pasteRows(rows: readonly EnvRow[], text: string): EnvRow[] {
  const out = rows.filter((r) => r.key || r.value).map((r) => ({ ...r }));
  for (const p of parsePastedEnv(text)) {
    const existing = out.find((r) => r.key === p.key);
    if (existing) existing.value = p.value;
    else out.push(p);
  }
  return out;
}

async function writeClipboard(text: string) {
  try {
    await writeClipboardText(text);
  } catch {
    /* clipboard unavailable */
  }
}

/** Edits user variables and shows the inherited system variables. */
export function EnvDialog({
  env,
  includeSystemEnv,
  onOk,
  onClose,
}: {
  env: RunConfig["env"];
  includeSystemEnv: boolean;
  onOk: (env: RunConfig["env"], includeSystemEnv: boolean) => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<EnvRow[]>(() => envRows(env));
  const [selection, setSelection] = useState<RowSelection | null>(null);
  const [include, setInclude] = useState(includeSystemEnv);
  const [system, setSystem] = useState<Array<[string, string]> | null>(() => (isTauri() ? null : []));
  const lastName = useRef<HTMLInputElement>(null);
  const focusAddedRow = useRef(false);
  const { error } = envFromRows(rows);
  const tx = useTx();
  const txTemplate = useTxTemplate();

  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    commands
      .runSystemEnv()
      .then((vars) => live && setSystem(Object.entries(vars).sort(([a], [b]) => a.localeCompare(b))))
      .catch(() => live && setSystem([]));
    return () => {
      live = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (!focusAddedRow.current) return;
    focusAddedRow.current = false;
    lastName.current?.focus();
  }, [rows.length]);

  const set = (i: number, patch: Partial<EnvRow>) =>
    setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const add = () => {
    focusAddedRow.current = true;
    setRows((r) => [...r, { key: "", value: "" }]);
  };
  const remove = () => {
    if (!selected.size) return;
    setRows((r) => r.filter((_, j) => !selected.has(j)));
    setSelection(null);
  };
  const paste = async () => {
    try {
      const text = await readClipboardPlainText();
      setRows((r) => pasteRows(r, text));
    } catch {
      /* clipboard unavailable */
    }
  };
  const overridden = new Set(rows.map((r) => r.key));
  // Rows have no identity but their position: names can repeat while they are typed.
  const positions = rows.map((_, i) => ({ key: String(i) }));
  const selected = new Set(selection ? selectedRows(positions, selection).map((r) => Number(r.key)) : []);
  const select = (i: number, mode?: "single" | "range" | "toggle") =>
    setSelection((s) => selectRow(positions, s ?? { lead: -1, anchor: i, keys: null }, i, mode));
  const onRowMouseDown = (e: ReactMouseEvent<HTMLDivElement>, i: number) => {
    if (e.button !== 0) return;
    const mode = e.shiftKey ? "range" : hasPrimaryModifier(e) ? "toggle" : "single";
    // Shift+click in the row being edited extends the text selection of its field.
    if (mode === "range" && selected.size === 1 && selected.has(i)) return;
    // Focus stays where it is: the field under the pointer would select its row alone.
    if (mode !== "single") e.preventDefault();
    select(i, mode);
  };

  return (
    <Dialog
      open
      title="Environment Variables"
      onClose={onClose}
      width={560}
      resizable="both"
      minWidth={360}
      minHeight={340}
      className={styles.envWindow}
      buttons={[
        {
          label: "OK",
          role: "default",
          disabled: !!error,
          onClick: () => {
            onOk(envFromRows(rows).env, include);
            onClose();
          },
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.envDialog}>
        <span className={styles.fieldLabel}>
          <T>User environment variables:</T>
        </span>
        <div className={styles.envPanel}>
          <div className={styles.editToolbar} role="toolbar" aria-label={tx("User environment variables")}>
            <IconButton icon="plus" size="small" iconSize={14} title="Add" onClick={add} />
            <IconButton
              icon="minus"
              size="small"
              iconSize={14}
              title="Remove"
              disabled={!selected.size}
              onClick={remove}
            />
            <IconButton
              icon="copy"
              size="small"
              iconSize={13}
              title="Copy"
              disabled={!rows.length}
              onClick={() =>
                void writeClipboard(rowsText(selected.size ? rows.filter((_, i) => selected.has(i)) : rows))
              }
            />
            <IconButton icon="paste" size="small" iconSize={13} title="Paste" onClick={() => void paste()} />
          </div>
          <div className={styles.envGrid} role="table" aria-label={tx("User environment variables")}>
            <div className={styles.envHeader} role="row">
              <span role="columnheader">
                <T>Name</T>
              </span>
              <span role="columnheader">
                <T>Value</T>
              </span>
            </div>
            {rows.map((r, i) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- row fields are edited in place; position is the identity
                key={i}
                role="row"
                className={clsx(styles.envGridRow, selected.has(i) && styles.editItemSelected)}
                onMouseDown={(e) => onRowMouseDown(e, i)}
                onFocus={() => select(i)}
              >
                <div role="cell">
                  <Input
                    ref={i === rows.length - 1 ? lastName : undefined}
                    mono
                    variant="bare"
                    aria-label={txTemplate(`Variable ${i + 1} name`)}
                    value={r.key}
                    onChange={(e) => set(i, { key: e.target.value })}
                  />
                </div>
                <div role="cell">
                  <Input
                    mono
                    variant="bare"
                    aria-label={txTemplate(`Variable ${i + 1} value`)}
                    value={r.value}
                    onChange={(e) => set(i, { value: e.target.value })}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
        {error && (
          <span className={styles.envError} role="alert">
            {txTemplate(error)}
          </span>
        )}
        <Checkbox checked={include} onChange={setInclude} label="Include system environment variables" />
        <div className={clsx(styles.envPanel, !include && styles.envDisabled)}>
          <div className={styles.editToolbar} role="toolbar" aria-label={tx("System environment variables")}>
            <IconButton
              icon="copy"
              size="small"
              iconSize={13}
              title="Copy"
              disabled={!system?.length}
              onClick={() => void writeClipboard(rowsText((system ?? []).map(([key, value]) => ({ key, value }))))}
            />
          </div>
          <div className={styles.envGrid} role="table" aria-label={tx("System environment variables")}>
            <div className={styles.envHeader} role="row">
              <span role="columnheader">
                <T>Name</T>
              </span>
              <span role="columnheader">
                <T>Value</T>
              </span>
            </div>
            {system === null && (
              <div className={styles.chooserMuted}>
                <T>Loading…</T>
              </div>
            )}
            {system?.map(([k, v]) => (
              <div
                key={k}
                role="row"
                className={clsx(styles.envGridRow, styles.envSystemRow, overridden.has(k) && styles.envOverridden)}
                title={`${k}=${v}`}
              >
                <span className={styles.envCell} role="cell">
                  {k}
                </span>
                <span className={styles.envCell} role="cell">
                  {v}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
