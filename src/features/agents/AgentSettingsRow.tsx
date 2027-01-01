import type { ReactNode } from "react";
import styles from "./AgentList.module.css";

/** "Label: control", with an optional hint under the control. */
export function Row({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      {htmlFor ? (
        <label className={styles.label} htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <span className={styles.label}>{label}</span>
      )}
      <div className={styles.control}>{children}</div>
      {hint && <p className={styles.rowHint}>{hint}</p>}
    </>
  );
}
