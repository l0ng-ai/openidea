/**
 * Last commit time of each branch of `repo`, for ordering the Containing branches
 * list. The branch list of the selected repository is reused when it is loaded;
 * another repository's list is read through the shared branch cache and refreshed
 * only when that repository's refs change.
 */
import { useEffect, useMemo, useState } from "react";
import { branchLines, knownGitBranches, refCacheKey, useVcs } from "../store";

interface Cached {
  token: string;
  times: ReadonlyMap<string, number>;
}

const EMPTY: ReadonlyMap<string, number> = new Map();
const cache = new Map<string, Cached>();

function timesOf(branches: readonly { name: string; lastCommitMs: number | null }[]): ReadonlyMap<string, number> {
  return new Map(branches.map((branch) => [branch.name, branch.lastCommitMs ?? -Infinity]));
}

export function useBranchLastCommits(repo: string | null): ReadonlyMap<string, number> {
  const refsVersion = useVcs((s) => s.refsVersion);
  const serverKey = useVcs((s) => (repo ? s.serverRefsKeys[repo] : undefined));
  const repoRefsVersion = useVcs((s) => (repo ? (s.repoRefsVersion[repo] ?? 0) : 0));
  const loaded = useVcs((s) => (repo && s.repo === repo && s.branchesLoaded ? s.branches : null));
  const loadedTimes = useMemo(() => (loaded ? timesOf(loaded) : null), [loaded]);
  const token = serverKey !== undefined ? `${serverKey}#${repoRefsVersion}` : `v${refsVersion}`;
  const [fetched, setFetched] = useState<{ repo: string; token: string; times: ReadonlyMap<string, number> } | null>(
    null,
  );
  useEffect(() => {
    if (!repo || loaded) return;
    const hit = cache.get(repo);
    if (hit?.token === token) return;
    let cancelled = false;
    Promise.resolve()
      .then(() => branchLines(repo, false))
      .then((branches) => {
        if (cancelled) return;
        const currentKey = refCacheKey(repo);
        if (currentKey !== undefined && currentKey !== token) return;
        const times = timesOf(branches);
        cache.set(repo, { token, times });
        setFetched({ repo, token, times });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [repo, token, loaded]);
  if (!repo) return EMPTY;
  if (loadedTimes) return loadedTimes;
  const hit = cache.get(repo);
  if (hit?.token === token) return hit.times;
  if (fetched?.repo === repo && fetched.token === token) return fetched.times;
  const known = knownGitBranches(repo);
  return known ? timesOf(known) : EMPTY;
}
