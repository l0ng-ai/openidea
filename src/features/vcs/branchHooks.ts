/** Lightweight React hooks for repository branch state. */
import { useEffect, useState } from "react";
import type { Branch, BranchInfo } from "@/bindings";
import { call, commands } from "@/platform/ipc";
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
