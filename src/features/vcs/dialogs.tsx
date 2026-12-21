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
import { useTx } from "@/platform/i18n";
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
  const [value, setValue] = useState(initial);
  const [checked, setChecked] = useState(checkbox?.initial ?? false);
  const [scope, setScope] = useState(props.scope?.initial);
  const [overwrite, setOverwrite] = useState(false);
  const [touched, setTouched] = useState(!!props.validateInitial && initial !== "");
  const [completing, setCompleting] = useState(false);
  const [active, setActive] = useState(-1);
  const prefixes = typeof props.prefixes === "function" ? props.prefixes(scope) : props.prefixes;
  const hasPrefixes = !!prefixes?.length;
  const { input, composing } = useSanitizedField(
    value,
    (next) => {
      setTouched(true);
      if (next.trim() !== value.trim()) setOverwrite(false);
      setValue(next);
      if (hasPrefixes) {
        setActive(-1);
        setCompleting(true);
      }
    },
    sanitize,
  );
  const suggestions =
    !composing && completing && value
      ? (prefixes?.filter((p) => p.length > value.length && p.startsWith(value)) ?? [])
      : [];
  const shown = suggestions.length > 0;
  const canOverwrite = props.overwriteBranch?.(value, scope) ?? false;
  const error = validate
    ? validate(value, canOverwrite && overwrite, scope)
    : value.trim()
      ? null
      : "Value must not be empty";
  const invalid = !composing && touched && !!error;
  const errorId = invalid && value ? `${fieldId}-error` : undefined;
  const submit = () => {
    if (composing) return;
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
        { label: okLabel, role: "default", disabled: composing || !!error, onClick: submit },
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
          {...input}
          id={fieldId}
          data-autofocus
          aria-label={label ? undefined : title}
          aria-describedby={errorId}
          role={hasPrefixes ? "combobox" : undefined}
          aria-autocomplete={hasPrefixes ? "list" : undefined}
          aria-expanded={hasPrefixes ? shown : undefined}
          aria-controls={shown ? listId : undefined}
          aria-activedescendant={shown && suggestions[active] ? `${listId}-${active}` : undefined}
          mono={mono}
          placeholder={placeholder}
          invalid={invalid}
          autoSelect={initial !== ""}
          onKeyDown={hasPrefixes ? onPrefixKey : undefined}
          onBlur={hasPrefixes ? () => setCompleting(false) : undefined}
        />
        <Popup
          open={shown}
          anchor={input.ref}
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
  /**
   * Offered values the caller knows are gone: struck through and muted but still selectable, so a
   * stale choice stays visible for diagnosis instead of vanishing from the list.
   */
  unavailable?: ReadonlySet<string>;
}

/** Splits a comma-separated list, trimming blanks. */
export function splitList(text: string): string[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Log Branch / User filters › Select…: a multi-select popup under the filter; `onDone(null)` when dismissed. */
export function ChooseManyPopup(
  props: ChooseManyOptions & { anchor: HTMLElement; onDone: (r: string[] | null) => void },
) {
  const { title, options, initial, customLabel, okLabel = "OK", unavailable, anchor, onDone } = props;
  const tx = useTx();
  const gone = (v: string) => unavailable?.has(v) ?? false;
  const [query, setQuery] = useState("");
  // A value the caller offers but no longer has is kept in the selection: it stays part of the
  // filter until something that can confirm it is gone drops it, so narrowing the list to another
  // repository or another branch cannot silently lose it. It is only drawn struck through.
  const [checked, setChecked] = useState(() => new Set(initial.filter((v) => options.includes(v))));
  const [custom, setCustom] = useState(() => initial.filter((v) => !options.includes(v)).join(", "));
  const q = query.trim().toLowerCase();
  const shown = q ? options.filter((o) => o.toLowerCase().includes(q)) : options;
  const submit = () => onDone([...options.filter((o) => checked.has(o)), ...(customLabel ? splitList(custom) : [])]);
  return (
    <Popup
      open
      trapFocus
      anchor={anchor}
      onClose={() => onDone(null)}
      aria-label={tx(title)}
      className={styles.choicePopup}
    >
      <form
        className={styles.choiceForm}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onKeyDown={(e) => {
          // Enter that confirms an IME composition must not apply the filter.
          if (e.key === "Enter" && isImeKey(e.nativeEvent)) e.preventDefault();
        }}
      >
        <Input
          data-autofocus
          aria-label="Filter"
          placeholder="Filter"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className={styles.choiceList} role="group" aria-label={tx(title)}>
          {shown.map((o) => {
            const missing = gone(o);
            return (
              <div key={o} className={styles.fileRow}>
                <Checkbox
                  checked={checked.has(o)}
                  label={o}
                  className={missing ? styles.gone : undefined}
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
            );
          })}
          {!shown.length && (
            <div className={styles.choiceEmpty}>
              <T>No matches</T>
            </div>
          )}
        </div>
        {customLabel && (
          <div className={styles.choiceCustom}>
            <label className={styles.fieldLabel}>
              <T>{customLabel}</T>
            </label>
            <Input aria-label={customLabel} value={custom} onChange={(e) => setCustom(e.target.value)} />
          </div>
        )}
        <div className={styles.choiceFooter}>
          <Button type="submit" variant="primary">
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
