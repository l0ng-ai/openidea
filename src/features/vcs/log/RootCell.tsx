import { tx } from "@/platform/i18n";
import clsx from "clsx";
import type { CSSProperties } from "react";
import styles from "../GitLog.module.css";
import { updateLogOptions } from "../logStore";
import { repoColorOf } from "../repoBranches";
import { repoName, useVcs } from "../store";

/** Where a row sits in its run of commits from one repository (IDEA's `RepositoryColorStripeSegment`). */
export type RootSegment = "single" | "start" | "middle" | "end";

export function rootSegment(prev: string | null, current: string, next: string | null): RootSegment {
  const samePrev = prev === current;
  const sameNext = next === current;
  if (samePrev && sameNext) return "middle";
  if (samePrev) return "end";
  return sameNext ? "start" : "single";
}

/**
 * The Repository column's cell (IDEA's `NewUiRootCellRenderer`): the repository's colour stripe,
 * joined across consecutive commits of one repository. With Root Names the stripe widens to hold
 * the name, shown on the first row of each run. A click toggles Root Names without selecting the row.
 */
export function RootCell({
  root,
  segment,
  names,
  showName,
  width,
}: {
  root: string;
  segment: RootSegment;
  names: boolean;
  showName: boolean;
  width: number;
}) {
  const slot = useVcs((s) => repoColorOf(root, s.roots, s.branchRoots));
  return (
    <span
      className={clsx(styles.colRepository, styles.rootCell, names && styles.rootNames)}
      style={{ width }}
      title={`${root}\n${tx(names ? "Click to collapse" : "Click to expand")}`}
      onMouseDown={(e) => {
        if (e.button === 0) e.stopPropagation();
      }}
      onClick={() => updateLogOptions({ showRootNames: !names })}
    >
      <span
        className={styles.rootStripe}
        data-segment={segment}
        style={slot === null ? undefined : ({ "--root-color": `var(--repo-color-${slot})` } as CSSProperties)}
        aria-hidden="true"
      />
      {names && showName && <span className={styles.rootName}>{repoName(root)}</span>}
    </span>
  );
}
