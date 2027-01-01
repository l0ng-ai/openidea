/** What the sbt tool window's header shares with its tree, which loads when the window opens. */
import { create } from "zustand";
import type { SbtBuild } from "@/platform/ipc";
import { sbtChildren, sbtRoots, type SbtNode } from "./sbt";
import { useBuild } from "./store";

export const useSbtTree = create<{ expanded: Set<string> | null }>(() => ({ expanded: null }));

/** Every expandable node's key (Expand All). */
export function sbtExpandableKeys(builds: readonly SbtBuild[]): Set<string> {
  const configs = useBuild.getState().configs;
  const out = new Set<string>();
  const walk = (nodes: readonly SbtNode[]) => {
    for (const n of nodes) {
      const kids = sbtChildren(n, configs);
      if (!kids?.length) continue;
      out.add(n.key);
      walk(kids);
    }
  };
  walk(sbtRoots(builds));
  return out;
}
