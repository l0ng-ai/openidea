/**
 * The included changes by kind, as IDEA's CommitLegendComponent counts them: added (new
 * files + unversioned ones, "1+2" when both), modified, deleted; only those there are. `compact`
 * is the narrow form (`+2 *1 -1`), as IDEA's legend shows it where the full one does not fit.
 */
import type { FileStatus } from "@/bindings";
import { tx } from "@/platform/i18n";
import { effectiveKind } from "./model";

export interface LegendChunk {
  kind: "added" | "modified" | "deleted";
  text: string;
  compact: string;
}

export function commitLegend(included: readonly FileStatus[]): LegendChunk[] {
  let created = 0;
  let unversioned = 0;
  let modified = 0;
  let deleted = 0;
  for (const f of included) {
    const kind = effectiveKind(f);
    if (kind === "untracked") unversioned++;
    else if (kind === "added") created++;
    else if (kind === "deleted") deleted++;
    else modified++;
  }
  const added = created && unversioned ? `${created}+${unversioned}` : Math.max(created, unversioned);
  return [
    ...(added ? [{ kind: "added" as const, text: tx`${added} added`, compact: `+${added}` }] : []),
    ...(modified ? [{ kind: "modified" as const, text: tx`${modified} modified`, compact: `*${modified}` }] : []),
    ...(deleted ? [{ kind: "deleted" as const, text: tx`${deleted} deleted`, compact: `-${deleted}` }] : []),
  ];
}
