import clsx from "clsx";
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import styles from "./Chip.module.css";

/** A read-only or selectable fact/filter pill in a row of controls. */
export function Chip({
  icon,
  children,
  title,
  selected,
  onClick,
  className,
}: {
  icon?: IconName | (string & {});
  children: ReactNode;
  title?: string;
  selected?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  if (onClick) {
    return (
      <button
        type="button"
        aria-pressed={selected}
        onClick={onClick}
        title={title}
        className={clsx(styles.chip, styles.interactive, selected && styles.selected, className)}
      >
        {icon && <Icon name={icon} size={14} className={styles.icon} />}
        <span className={styles.label}>{children}</span>
      </button>
    );
  }
  return (
    <span className={clsx(styles.chip, selected && styles.selected, className)} title={title}>
      {icon && <Icon name={icon} size={14} className={styles.icon} />}
      <span className={styles.label}>{children}</span>
    </span>
  );
}
