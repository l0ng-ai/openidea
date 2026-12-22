import { useEffect, useEffectEvent, useState } from "react";
import type { ReviewFileDetail, ReviewSummary } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { readReviewDetails, REVIEW_BATCH, type ReviewEntry } from "./reviewFiles";
import type { useReviewHistory } from "./reviewHistory";
import type { ReviewSelection, ReviewStep } from "./reviewSelection";
import { requestReview, type ReviewRoot } from "./reviewStore";

function matchesCommit(
  repo: string,
  tip: string,
  before: Map<string, string>,
  done: (matched?: ReviewSummary) => void,
) {
  const fail = () => done();
  const target = { kind: "range", oldest: tip, newest: tip } as const;
  function verify(summary: ReviewSummary) {
    const { files } = summary;
    if (
      !files ||
      summary.head !== tip ||
      summary.total !== before.size ||
      files.length !== before.size ||
      files.some((file) => !before.has(file.path))
    )
      return fail();
    function compare(offset: number) {
      const batch = files!.slice(offset, offset + REVIEW_BATCH);
      if (!batch.length) return done(summary);
      cancel = readReviewDetails(
        repo,
        summary,
        batch,
        (values) => {
          if (values.length !== batch.length || values.some((v) => !v.snapshot || before.get(v.path) !== v.snapshot))
            return fail();
          compare(offset + batch.length);
        },
        fail,
      );
    }
    compare(0);
  }
  let cancel = requestReview((id) => call(commands.vcsReviewSummary(repo, target, "files", id)), verify, fail);
  return () => cancel();
}

function snapshots(
  entries: ReviewEntry[],
  details: Map<string, ReviewFileDetail> | undefined,
  available: Map<string, string>,
) {
  const before = new Map<string, string>();
  for (const entry of entries) {
    const snapshot = details?.get(entry.key)?.snapshot;
    if (!snapshot || !available.has(entry.key) || entry.summary.total !== entries.length) return;
    before.set(entry.file.path, snapshot);
  }
  return before;
}

/** Rebind the selection to the new first-parent walks. A hash still in Git may be outside this review. */
export function useReviewRefresh(
  selection: ReviewSelection[],
  roots: ReviewRoot[],
  history: Pick<ReturnType<typeof useReviewHistory>, "historyRows" | "load">,
  entries: ReviewEntry[],
  details: Map<string, ReviewFileDetail> | undefined,
  available: Map<string, string>,
  update: (next: ReviewSelection[], notice?: string, verified?: ReviewSummary) => void,
) {
  const changed = selection.filter(({ lead }) => {
    const summary = roots.find((r) => r.repo === lead.repo)?.summary;
    return summary && (summary.head !== lead.head || summary.mergeBase !== lead.mergeBase);
  });
  const single = selection.length === 1 ? changed[0] : undefined;
  const local = single && !single.lead.commit && !single.anchor.commit ? single.lead : undefined;
  const tip = local && roots.find((r) => r.repo === local.repo)?.summary?.head;
  const [previous, setPrevious] = useState<{ step?: ReviewStep; files?: Map<string, string> }>({});
  // A late batch read from the working tree may already describe the next change.
  if (previous.step !== local)
    setPrevious({
      step: local,
      files: local && entries[0]?.summary.head === local.head ? snapshots(entries, details, available) : undefined,
    });
  const { historyRows: rows } = history;
  const refresh = useEffectEvent(() => {
    if (!changed.length) return;
    const steps = new Map<string, ReviewStep>();
    for (const row of rows) if (row.kind === "step") steps.set(row.key, row.step);
    const next = selection.slice();
    for (const current of changed) {
      const { repo } = current.lead;
      const anchor = steps.get(current.anchor.key);
      const lead = steps.get(current.lead.key);
      const candidate = local && tip ? steps.get(repo + "\0" + tip) : undefined;
      if (!lead || !anchor || (local && tip && !candidate)) {
        const more = rows.find(
          (row) =>
            row.kind === "more" &&
            row.walk.repo === repo &&
            (!row.walk.parents.length || current.lead.parents.includes(row.walk.parents.at(-1)!)),
        );
        if (more?.kind === "more") {
          if (!more.page?.error) {
            history.load(more.walk);
            return;
          }
          if (!local) return;
        }
      }
      if (!anchor || !lead || anchor.walk !== lead.walk) {
        update([], tx("The selected commits are no longer in this review. Showing All Changes."));
        return;
      }
      next[selection.indexOf(current)] = { anchor, lead };
      if (local && tip !== local.head) {
        const stay = () =>
          update(next, tx("Could not match the previous changes to the new commit. Staying on Uncommitted."));
        const parents = candidate?.commit?.parents;
        if (
          !candidate ||
          !tip ||
          !local.head ||
          parents?.length !== 1 ||
          parents[0] !== local.head ||
          !previous.files?.size
        )
          return stay();
        return matchesCommit(repo, tip, previous.files, (same) =>
          same ? update([{ anchor: candidate, lead: candidate }], undefined, same) : stay(),
        );
      }
    }
    update(next);
  });
  useEffect(() => refresh(), [rows, selection, previous]);
}
