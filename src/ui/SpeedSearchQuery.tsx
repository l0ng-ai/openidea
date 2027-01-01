import clsx from "clsx";
import { Icon } from "./icons";
import styles from "./SpeedSearchQuery.module.css";

interface SpeedSearchQueryProps {
  /**
   * The typed query.
   */
  query: string;
  /**
   * Size of the search icon.
   */
  iconSize: number;
  /**
   * Shows the query in the error colour: nothing matches it.
   */
  noMatch?: boolean;
  /**
   * Shows a blinking caret after the query.
   */
  caret?: boolean;
  /**
   * Extra class of the query text, for its owner's spacing.
   */
  queryClassName?: string;
  /**
   * Extra class of the caret, for its owner's spacing.
   */
  caretClassName?: string;
}

/**
 * The inside of a speed search: search icon, the query announced to screen readers and an
 * optional caret. Its owner positions the container (tree overlay, menu row).
 */
export function SpeedSearchQuery({
  query,
  iconSize,
  noMatch = false,
  caret = false,
  queryClassName,
  caretClassName,
}: SpeedSearchQueryProps) {
  return (
    <>
      <Icon name="search" size={iconSize} />
      <span className={clsx(styles.query, noMatch && styles.noMatch, queryClassName)} role="status" aria-live="polite">
        {query}
      </span>
      {caret && <span className={clsx(styles.caret, caretClassName)} aria-hidden="true" />}
    </>
  );
}
