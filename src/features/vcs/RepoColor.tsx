import type { ReactNode } from "react";
import clsx from "clsx";
import { repoColorOf } from "./repoBranches";
import { useVcs } from "./store";
import styles from "./common.module.css";

/** A repository's colour square (`--project-color-<slot>`), as the branches popup draws it. */
export function RepoSwatch({ slot, className }: { slot: number; className?: string }) {
  return (
    <span
      className={clsx(styles.repoColor, className)}
      style={{ background: `var(--project-color-${slot})` }}
      data-repo-color={slot}
      aria-hidden="true"
    />
  );
}

/** `root`'s colour square, the colour of its row in the branches popup; `fallback` with a single repository. */
export function RepoColor({
  root,
  fallback = null,
  className,
}: {
  root: string;
  fallback?: ReactNode;
  className?: string;
}) {
  const slot = useVcs((s) => repoColorOf(root, s.roots, s.branchRoots));
  return slot === null ? fallback : <RepoSwatch slot={slot} className={className} />;
}
