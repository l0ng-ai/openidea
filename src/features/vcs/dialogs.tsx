/** Imperative dialogs for VCS actions, rendered by one overlay contribution. */
import { Fragment, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { create } from "zustand";
import {
  Button,
  Checkbox,
  Dialog,
  HighlightedText,
  Input,
  List,
  Popup,
  Select,
  T,
  listNavigate,
  useSanitizedField,
} from "@/ui";
import type { SelectOption } from "@/ui/Select";
import { isImeKey } from "@/platform/ime";
import { tx, useTx } from "@/platform/i18n";
import { confirm } from "@/workbench/messages";
import styles from "./common.module.css";

interface DialogEntry {
  id: number;
  key?: string;
  render: (close: () => void) => ReactNode;
}

const useVcsDialogs = create<{ stack: DialogEntry[] }>(() => ({ stack: [] }));
let seq = 0;

const closeEntry = (id: number) => useVcsDialogs.setState((s) => ({ stack: s.stack.filter((e) => e.id !== id) }));

/** Whether a dialog opened with `key` is showing. */
export const isDialogOpen = (key: string) => useVcsDialogs.getState().stack.some((e) => e.key === key);

/** Shows `render(close)` above the workbench; returns `close`. `key` names it for `isDialogOpen`. */
export function openDialog(render: (close: () => void) => ReactNode, key?: string): () => void {
  const id = ++seq;
  useVcsDialogs.setState((s) => ({ stack: [...s.stack, { id, key, render }] }));
  return () => closeEntry(id);
}

export function VcsDialogHost() {
  const stack = useVcsDialogs((s) => s.stack);
  return (
    <>
      {stack.map((e) => (
        <Fragment key={e.id}>{e.render(() => closeEntry(e.id))}</Fragment>
      ))}
    </>
  );
}

export interface PromptOptions {
  title: string;
  label?: string;
  labelPlacement?: "inline";
  initial?: string;
  placeholder?: string;
  okLabel?: string;
  mono?: boolean;
  /** Returns an error message, or null when valid. */
  validate?: (value: string, overwrite: boolean, scope?: string) => string | null;
  /** Rewrites the field as the user types or pastes (e.g. spaces in a branch name). */
  sanitize?: (value: string) => string;
  /** Show the prefilled value's problem (e.g. the branch exists) before it is edited. */
  validateInitial?: boolean;
  /** Optional checkbox below the field. */
  checkbox?: { label: string; initial: boolean };
  overwriteBranch?: (value: string, scope?: string) => boolean;
  scope?: { label: string; initial: string; options: readonly SelectOption[] };
  /** Branch name prefixes in the order the New Branch dialog should suggest them. */
  prefixes?: readonly string[] | ((scope?: string) => readonly string[]);
}

export interface PromptResult {
  value: string;
  checked: boolean;
  overwrite?: boolean;
  scope?: string;
}

export function promptText(opts: PromptOptions): Promise<PromptResult | null> {
  return new Promise((resolve) => {
    const close = openDialog(() => (
      <PromptDialog
        {...opts}
        onDone={(r) => {
          close();
          resolve(r);
        }}
      />
    ));
  });
}

function PromptDialog(props: PromptOptions & { onDone: (r: PromptResult | null) => void }) {
  const {
    title,
    label,
    labelPlacement,
    initial = "",
    placeholder,
    okLabel = "OK",
    mono,
    validate,
    sanitize,
    checkbox,
    onDone,
  } = props;
  const tx = useTx();
  const fieldId = useId();
  const scopeId = `${fieldId}-scope`;
  const listId = `${fieldId}-prefixes`;
  const inline = !!label && labelPlacement === "inline";
  const { ref, clean } = useSanitizedField(sanitize);
  const [value, setValue] = useState(initial);
  const [checked, setChecked] = useState(checkbox?.initial ?? false);
  const [scope, setScope] = useState(props.scope?.initial);
  const [overwrite, setOverwrite] = useState(false);
  const [touched, setTouched] = useState(!!props.validateInitial && initial !== "");
  const [completing, setCompleting] = useState(false);
  const [active, setActive] = useState(-1);
  const prefixes = typeof props.prefixes === "function" ? props.prefixes(scope) : props.prefixes;
  const hasPrefixes = !!prefixes?.length;
  const suggestions =
    completing && value ? (prefixes?.filter((p) => p.length > value.length && p.startsWith(value)) ?? []) : [];
  const shown = suggestions.length > 0;
  const canOverwrite = props.overwriteBranch?.(value, scope) ?? false;
  const error = validate
    ? validate(value, canOverwrite && overwrite, scope)
    : value.trim()
      ? null
      : "Value must not be empty";
  const errorId = touched && error && value ? `${fieldId}-error` : undefined;
  const submit = () => {
    setTouched(true);
    if (!error)
      onDone({ value: value.trim(), checked, ...(canOverwrite ? { overwrite } : {}), ...(scope && { scope }) });
  };

  const acceptPrefix = (prefix: string) => {
    setValue(prefix);
    setOverwrite(false);
    // A trailing slash is expected while the user finishes the name.
    setTouched(false);
    setCompleting(false);
  };

  const onPrefixKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!shown || isImeKey(e.nativeEvent) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const next = listNavigate(e.key, { items: suggestions, active, wrap: true });
      if (next !== null) {
        e.preventDefault();
        setActive(next);
      }
      return;
    }
    const prefix = suggestions[active];
    if (e.key === "Enter" || (e.key === "Tab" && prefix)) {
      e.preventDefault();
      e.stopPropagation();
      if (prefix) acceptPrefix(prefix);
      else submit();
    }
  };
  const options = (checkbox || canOverwrite) && (
    <>
      {checkbox && <Checkbox checked={checked} onChange={setChecked} label={checkbox.label} />}
      {canOverwrite && <Checkbox checked={overwrite} onChange={setOverwrite} label="Overwrite existing branch" />}
    </>
  );
  return (
    <Dialog
      open
      title={title}
      onClose={() => onDone(null)}
      width={inline ? 520 : 420}
      buttons={[
        { label: okLabel, role: "default", disabled: !!error, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={clsx(styles.form, inline && styles.inlinePrompt)}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {label && (
          <label htmlFor={fieldId} className={styles.fieldLabel}>
            <T>{label}</T>
          </label>
        )}
        <Input
          ref={ref}
          id={fieldId}
          data-autofocus
          aria-label={label ? undefined : title}
          aria-describedby={errorId}
          role={hasPrefixes ? "combobox" : undefined}
          aria-autocomplete={hasPrefixes ? "list" : undefined}
          aria-expanded={hasPrefixes ? shown : undefined}
          aria-controls={shown ? listId : undefined}
          aria-activedescendant={shown && suggestions[active] ? `${listId}-${active}` : undefined}
          value={value}
          mono={mono}
          placeholder={placeholder}
          invalid={touched && !!error}
          autoSelect={initial !== ""}
          onChange={(e) => {
            setTouched(true);
            const next = clean(e);
            if (next.trim() !== value.trim()) setOverwrite(false);
            setValue(next);
            if (hasPrefixes) {
              setActive(-1);
              setCompleting(true);
            }
          }}
          onKeyDown={hasPrefixes ? onPrefixKey : undefined}
          onBlur={hasPrefixes ? () => setCompleting(false) : undefined}
        />
        <Popup
          open={shown}
          anchor={ref}
          matchWidth
          role="presentation"
          autoFocus={false}
          restoreFocus={false}
          onClose={() => setCompleting(false)}
          className={styles.prefixPopup}
        >
          <div style={{ height: Math.min(suggestions.length, 8) * 24 }}>
            <List
              id={listId}
              items={suggestions}
              getKey={(prefix) => prefix}
              activeIndex={active}
              onActivate={acceptPrefix}
              focusable={false}
              aria-label={tx("Branch name prefixes")}
              className={styles.prefixList}
              renderItem={(prefix, state) => (
                <span className={styles.targetName} title={prefix}>
                  <HighlightedText
                    text={prefix}
                    indices={Array.from({ length: value.length }, (_, i) => i)}
                    tone={state.active ? "accent" : "strong"}
                  />
                </span>
              )}
            />
          </div>
        </Popup>
        {props.scope && (
          <>
            <label className={styles.fieldLabel} htmlFor={scopeId}>
              <T>{props.scope.label}</T>
            </label>
            <Select
              id={scopeId}
              aria-label={tx(props.scope.label)}
              value={scope ?? null}
              options={props.scope.options}
              onChange={(next) => {
                setScope(next);
                setOverwrite(false);
                setTouched(true);
                setCompleting(false);
              }}
            />
          </>
        )}
        {errorId && (
          <div id={errorId} className={styles.error}>
            {error}
          </div>
        )}
        {inline && options ? <div className={styles.inlinePromptOptions}>{options}</div> : options}
      </form>
    </Dialog>
  );
}

export interface ConfirmOptions {
  title: string;
  message: ReactNode;
  okLabel?: string;
  danger?: boolean;
}

export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return confirm({
    title: opts.title,
    message: opts.message,
    ok: opts.okLabel ?? "OK",
    icon: opts.danger ? "warning" : "question",
  });
}

export interface ChooseManyOptions {
  title: string;
  /** Values offered as checkboxes. */
  options: readonly string[];
  initial: readonly string[];
  /** Label of a free-text field for values not in `options` (comma-separated). */
  customLabel?: string;
  okLabel?: string;
}

/** Splits a comma-separated list, trimming blanks. */
export function splitList(text: string): string[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Log filter › Branch / User › Select…: a multi-select list as a popup under the filter. */
export function chooseMany(opts: ChooseManyOptions, anchor: HTMLElement): Promise<string[] | null> {
  return new Promise((resolve) => {
    const close = openDialog(() => (
      <ChooseManyPopup
        {...opts}
        anchor={anchor}
        onDone={(r) => {
          close();
          resolve(r);
        }}
      />
    ));
  });
}

/** Log filter › Branch / User › Select…: a popup under the filter, like the Date menu. */
function ChooseManyPopup(props: ChooseManyOptions & { anchor: HTMLElement; onDone: (r: string[] | null) => void }) {
  const { title, options, initial, customLabel, okLabel = "OK", anchor, onDone } = props;
  const [query, setQuery] = useState("");
  const [checked, setChecked] = useState(() => new Set(initial.filter((v) => options.includes(v))));
  const [custom, setCustom] = useState(() => initial.filter((v) => !options.includes(v)).join(", "));
  const q = query.trim().toLowerCase();
  const shown = q ? options.filter((o) => o.toLowerCase().includes(q)) : options;
  const submit = () => onDone([...options.filter((o) => checked.has(o)), ...(customLabel ? splitList(custom) : [])]);
  return (
    <Popup open anchor={anchor} placement="bottom-start" onClose={() => onDone(null)} className={styles.choicePopup}>
      <form
        className={styles.choiceForm}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onDone(null);
          } else if (e.key === "Enter" && !isImeKey(e.nativeEvent) && e.target instanceof HTMLInputElement) {
            e.preventDefault();
            submit();
          }
        }}
      >
        <Input
          data-autofocus
          aria-label="Filter"
          placeholder="Filter"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />{" "}
        <div className={styles.choiceList}>
          <div className={styles.choiceRows} role="group" aria-label={title}>
            {shown.map((o) => (
              <div key={o} className={styles.fileRow}>
                <Checkbox
                  checked={checked.has(o)}
                  label={o}
                  onChange={(v) =>
                    setChecked((s) => {
                      const n = new Set(s);
                      if (v) n.add(o);
                      else n.delete(o);
                      return n;
                    })
                  }
                />
              </div>
            ))}
            {!shown.length && <div className={styles.choiceEmpty}>{q ? tx("No matches") : tx("No users")}</div>}
          </div>
        </div>
        {customLabel && (
          <>
            <label className={styles.fieldLabel}>
              <T>{customLabel}</T>
            </label>
            <Input aria-label={customLabel} value={custom} onChange={(e) => setCustom(e.target.value)} />
          </>
        )}
        <div className={styles.choiceFooter}>
          <Button variant="primary" onClick={submit}>
            {okLabel}
          </Button>
          <Button onClick={() => onDone(null)}>Cancel</Button>
        </div>
      </form>
    </Popup>
  );
}

/** Local date of an `<input type="date">` value (`2024-05-01`) as epoch ms at local midnight. */
export function parseDay(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

/** Date filter › Select…: `after` inclusive, `before` the day after the chosen "To" date. */
export function chooseDateRange(): Promise<{ after: number | null; before: number | null } | null> {
  return new Promise((resolve) => {
    const close = openDialog(() => (
      <DateRangeDialog
        onDone={(r) => {
          close();
          resolve(r);
        }}
      />
    ));
  });
}

function DateRangeDialog({ onDone }: { onDone: (r: { after: number | null; before: number | null } | null) => void }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const after = parseDay(from);
  const toDay = parseDay(to);
  const before = toDay == null ? null : new Date(toDay).setDate(new Date(toDay).getDate() + 1);
  const error =
    after == null && before == null
      ? "Choose a start or end date"
      : after != null && before != null && after >= before
        ? "The start date is after the end date"
        : null;
  const submit = () => {
    if (!error) onDone({ after, before });
  };
  return (
    <Dialog
      open
      title="Filter by Date"
      onClose={() => onDone(null)}
      width={360}
      buttons={[
        { label: "OK", role: "default", disabled: !!error, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className={styles.fieldLabel}>
          <T>From:</T>
        </label>
        <Input data-autofocus type="date" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} />
        <label className={styles.fieldLabel}>
          <T>To:</T>
        </label>
        <Input type="date" aria-label="To" value={to} onChange={(e) => setTo(e.target.value)} />
        {(from || to) && error && <div className={styles.error}>{error}</div>}
      </form>
    </Dialog>
  );
}
