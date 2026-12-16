/**
 * Last commit time of each branch of `repo`, for ordering the Containing branches
 * list. The branch list of the selected repository is reused when it is loaded;
 * another repository's list is read once per VCS generation and kept.
 */
import { useEffect, useMemo, useState } from "react";
import { call, commands } from "@/platform/ipc";
import { useVcs } from "../store";

interface Cached {
  version: number;
  times: ReadonlyMap<string, number>;
}

const EMPTY: ReadonlyMap<string, number> = new Map();
const cache = new Map<string, Cached>();

function timesOf(branches: readonly { name: string; lastCommitMs: number | null }[]): ReadonlyMap<string, number> {
  return new Map(branches.map((branch) => [branch.name, branch.lastCommitMs ?? -Infinity]));
}

export function useBranchLastCommits(repo: string | null): ReadonlyMap<string, number> {
  const version = useVcs((s) => s.version);
  const loaded = useVcs((s) => (repo && s.repo === repo && s.branchesLoaded ? s.branches : null));
  const loadedTimes = useMemo(() => (loaded ? timesOf(loaded) : null), [loaded]);
  const [fetched, setFetched] = useState<{ repo: string; version: number; times: ReadonlyMap<string, number> } | null>(
    null,
  );
  useEffect(() => {
    if (!repo || loaded) return;
    const hit = cache.get(repo);
    if (hit?.version === version) return;
    let cancelled = false;
    Promise.resolve()
      .then(() => call(commands.vcsBranches(repo)))
      .then((branches) => {
        const times = timesOf(branches);
        cache.set(repo, { version, times });
        if (!cancelled) setFetched({ repo, version, times });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [repo, version, loaded]);
  if (!repo) return EMPTY;
  if (loadedTimes) return loadedTimes;
  const hit = cache.get(repo);
  if (hit?.version === version) return hit.times;
  if (fetched?.repo === repo && fetched.version === version) return fetched.times;
  return EMPTY;
}
