import type { CSSProperties } from "react";
import { tx } from "@/platform/i18n";
import { Icon } from "@/ui";
import styles from "./Reviews.module.css";

const FIVE = [1, 2, 3, 4, 5];

/** `value` of five stars, filled to the fraction. */
export function Stars({ value, size = 12 }: { value: number; size?: number }) {
  const row = (name: string) => FIVE.map((n) => <Icon key={n} name={name} size={size} />);
  return (
    <span
      className={styles.stars}
      role="img"
      aria-label={tx`${formatRating(value)} of 5 stars`}
      style={{ "--filled": `${(value / 5) * 100}%` } as CSSProperties}
    >
      <span className={styles.starRow}>{row("star-outline")}</span>
      <span className={styles.starFill}>{row("star")}</span>
    </span>
  );
}

export function formatRating(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value);
}

/** The average in the marketplace list and a plugin's header: a star and the number. */
export function RatingLabel({ rating }: { rating: { average: number; count: number } }) {
  const text = formatRating(rating.average);
  return (
    <span className={styles.ratingLabel} title={tx`${text} of 5 stars (${rating.count} reviews)`}>
      <Icon name="star" size={12} />
      {text}
    </span>
  );
}
