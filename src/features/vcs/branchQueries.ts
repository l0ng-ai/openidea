/** Branches as the Git dialogs read them. */
import { useEffect, useState } from "react";
import type { Branch, BranchInfo } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { sortRemote } from "./branches";
import { splitTracked } from "./pushTarget";
import { currentRepo, useVcs } from "./store";

const NO_BRANCHES: Branch[] = [];

export function useBranches(repo: string | null, enabled = true, refresh = 0): Branch[] {
  const [loaded, setLoaded] = useState<{ repo: string | null; branches: Branch[] } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void call(commands.vcsBranches(repo))
      .then((branches) => live && setLoaded({ repo, branches }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [enabled, repo, refresh]);
  return loaded?.repo === repo ? loaded.branches : NO_BRANCHES;
}

/** Remote branches of `remote` without the remote prefix (`origin/main` → `main`). */
export function remoteBranchesOf(branches: readonly Branch[], remote: string, remotes = [remote]): string[] {
  const prefix = `${remote}/`;
  return sortRemote(branches).flatMap(({ name }) => {
    if (!name.startsWith(prefix)) return [];
    const ref = splitTracked(name, remotes);
    return ref.remote === remote && ref.branch !== "HEAD" ? [ref.branch] : [];
  });
}

/** The repository's branch info: the store's for the selected repository, else read from git. */
export function useBranchInfo(repo: string | null) {
  // The store's branch is the selected repository's, whatever its system (a working copy's `trunk`).
  const [initial] = useState(() => ({ repo: currentRepo(), info: useVcs.getState().branch }));
  const [loaded, setLoaded] = useState<{ repo: string | null; info: BranchInfo | null } | null>(null);
  useEffect(() => {
    if (repo === initial.repo) return;
    let live = true;
    void call(commands.vcsBranchInfo(repo))
      .then((info) => live && setLoaded({ repo, info }))
      .catch(() => live && setLoaded({ repo, info: null }));
    return () => {
      live = false;
    };
  }, [repo, initial.repo]);
  if (repo === initial.repo) return initial.info;
  return loaded?.repo === repo ? loaded.info : null;
}
