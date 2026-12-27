import { useId, type ReactNode } from "react";
import clsx from "clsx";
import { Icon } from "./icons";
import styles from "./Checkbox.module.css";
import { useGivenTx } from "@/platform/i18n";

export interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  /** Fixed value: looks enabled, stays checked, and cannot be changed. */
  readOnly?: boolean;
  /** Tri-state display. */
  indeterminate?: boolean;
  className?: string;
  /** `-1` keeps it out of the Tab order, e.g. inside a grid that moves between cells itself. */
  tabIndex?: number;
  "aria-label"?: string;
  "aria-describedby"?: string;
}

export function Checkbox({
  checked,
  onChange,
  label,
  disabled,
  readOnly,
  indeterminate,
  className,
  tabIndex,
  ...aria
}: CheckboxProps) {
  const id = useId();
  const tx = useGivenTx();
  return (
    <label className={clsx(styles.row, disabled && styles.disabled, className)} htmlFor={id}>
      <span className={styles.boxWrap}>
        <input
          id={id}
          type="checkbox"
          className={styles.native}
          checked={checked}
          disabled={disabled || readOnly}
          tabIndex={tabIndex}
          aria-checked={indeterminate ? "mixed" : checked}
          aria-readonly={readOnly || undefined}
          aria-label={tx(aria["aria-label"])}
          aria-describedby={aria["aria-describedby"]}
          onChange={(e) => {
            if (!readOnly) onChange(e.target.checked);
          }}
          ref={(el) => {
            if (el) el.indeterminate = !!indeterminate;
          }}
        />
        <span className={clsx(styles.box, (checked || indeterminate) && styles.on)} aria-hidden>
          {indeterminate ? <Icon name="minus" size={12} /> : checked ? <Icon name="check" size={12} /> : null}
        </span>
      </span>
      {label != null && <span className={styles.label}>{typeof label === "string" ? tx(label) : label}</span>}
    </label>
  );
}

export interface RadioProps {
  checked: boolean;
  onChange: () => void;
  /** Radios with the same name form one group, moved through with the arrow keys. */
  name: string;
  label?: ReactNode;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
}

/** Radio button, drawn like the checkbox with a round box and a dot. */
export function Radio({ checked, onChange, name, label, disabled, className, ...aria }: RadioProps) {
  const id = useId();
  const tx = useGivenTx();
  return (
    <label className={clsx(styles.row, disabled && styles.disabled, className)} htmlFor={id}>
      <span className={styles.boxWrap}>
        <input
          id={id}
          type="radio"
          name={name}
          className={styles.native}
          checked={checked}
          disabled={disabled}
          aria-label={tx(aria["aria-label"])}
          aria-describedby={aria["aria-describedby"]}
          onChange={onChange}
        />
        <span className={clsx(styles.box, styles.radio, checked && styles.on)} aria-hidden />
      </span>
      {label != null && <span className={styles.label}>{typeof label === "string" ? tx(label) : label}</span>}
    </label>
  );
}

export interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}

/** Switch (`role="switch"`), drawn as IDEA's ON/OFF button. */
export function Toggle({ checked, onChange, label, disabled, className, ...aria }: ToggleProps) {
  return (
    <label className={clsx(styles.row, disabled && styles.disabled, className)}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={aria["aria-label"]}
        disabled={disabled}
        className={clsx(styles.switch, checked && styles.switchOn)}
        onClick={() => onChange(!checked)}
      >
        <span className={styles.knob} />
        <span className={styles.knobLabel} aria-hidden>
          {checked ? "ON" : "OFF"}
        </span>
      </button>
      {label != null && <span className={styles.label}>{label}</span>}
    </label>
  );
}
