import { useState } from "react";
import { Select } from "@/ui";
import { repoName, useVcs, vcsKindOf } from "./store";

/**
 * The repository choice of the Git dialogs (stash, pull, merge, rebase, worktrees), shown only
 * in projects with several Git repositories: a working copy of another system has none of
 * these operations, so it is not offered.
 */
export function RepoPicker({
  id,
  repo,
  onChange,
  className,
}: {
  id?: string;
  repo: string | null;
  onChange: (root: string) => void;
  className?: string;
}) {
  const [roots] = useState(() => useVcs.getState().roots.filter((root) => vcsKindOf(root) === "git"));
  if (roots.length < 2) return null;
  return (
    <Select
      id={id}
      aria-label="Repository"
      className={className}
      value={repo && roots.includes(repo) ? repo : (roots[0] ?? null)}
      options={roots.map((root) => ({ value: root, label: repoName(root), verbatim: true }))}
      onChange={onChange}
    />
  );
}
