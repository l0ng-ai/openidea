import { useEffectEvent, useLayoutEffect, type RefObject } from "react";
import type { CombinedDiffHandle } from "./CombinedDiff";
import type { ReviewRow } from "./reviewHistory";
import type { ReviewSelection } from "./reviewSelection";
import type { ReviewRoot } from "./reviewStore";

interface ReviewPosition {
  filter: string | null;
  lead: string;
  ranges: { repo: string; anchor: string; lead: string; parents: string[] }[];
  file: string | null;
  offset: number;
}

const prefix = "openidea.vcs.reviewPosition:";

export function readReviewPosition(project: string): ReviewPosition | undefined {
  if (!project) return;
  try {
    const saved = JSON.parse(localStorage.getItem(prefix + project) ?? "null") as ReviewPosition | null;
    if (
      saved &&
      typeof saved.lead === "string" &&
      (saved.filter === null || typeof saved.filter === "string") &&
      (saved.file === null || typeof saved.file === "string") &&
      Number.isFinite(saved.offset) &&
      Array.isArray(saved.ranges) &&
      saved.ranges.every(
        (r) =>
          typeof r.repo === "string" &&
          typeof r.anchor === "string" &&
          typeof r.lead === "string" &&
          Array.isArray(r.parents) &&
          r.parents.every((p) => typeof p === "string"),
      )
    )
      return saved;
  } catch {
    // Storage can be unavailable or contain an incomplete record.
  }
}

/** Resolve saved keys against the current history. Never send stored revisions to Git. */
export function restoreReview(saved: ReviewPosition, roots: ReviewRoot[], rows: ReviewRow[]) {
  if (!roots.length) return;
  if (saved.filter && !roots.some((r) => r.repo === saved.filter && !r.unavailable)) return null;
  const next: ReviewSelection[] = [];
  for (const range of saved.ranges) {
    const root = roots.find((r) => r.repo === range.repo);
    if (!root) return null;
    if (root.unavailable || root.error) return { failed: true };
    if (!root.summary?.files) return;
    const anchor = rows.find((row) => row.key === range.anchor);
    const lead = rows.find((row) => row.key === range.lead);
    if (anchor?.kind !== "step" || lead?.kind !== "step") {
      // One merge parent can fail while another still has the saved commit.
      let failed = false;
      for (const row of rows) {
        if (row.kind !== "more" || row.walk.repo !== range.repo) continue;
        const parent = row.walk.parents.at(-1);
        if (parent && !range.parents.includes(parent)) continue;
        if (row.page?.error) failed = true;
        else if (!row.page || row.page.loading) return;
        else return { more: row.walk };
      }
      return failed ? { failed: true } : null;
    }
    if (anchor.step.repo !== range.repo || lead.step.repo !== range.repo || anchor.step.walk !== lead.step.walk)
      return null;
    next.push({ anchor: anchor.step, lead: lead.step });
  }
  return { selection: next };
}

export function useSaveReviewPosition(
  project: string,
  filter: string | null,
  selection: ReviewSelection[],
  lead: string,
  active: string | null,
  handle: RefObject<CombinedDiffHandle | null>,
) {
  const persist = useEffectEvent((diff: CombinedDiffHandle | null) => {
    if (!project) return;
    const position = diff?.position();
    const saved: ReviewPosition = {
      filter,
      lead,
      ranges: selection.map(({ anchor, lead }) => ({
        repo: lead.repo,
        anchor: anchor.key,
        lead: lead.key,
        parents: lead.parents,
      })),
      file: active ?? position?.key ?? null,
      offset: position && (!active || active === position.key) ? position.offset : 0,
    };
    try {
      localStorage.setItem(prefix + project, JSON.stringify(saved));
    } catch {
      // A full storage area must not prevent closing the tab.
    }
  });
  // Capture the viewer before React detaches the ref. Scrolling across files
  // only updates the in-memory position until we leave the tab or the window.
  useLayoutEffect(() => {
    const diff = handle.current;
    const save = () => persist(diff);
    window.addEventListener("pagehide", save);
    window.addEventListener("beforeunload", save);
    window.addEventListener("blur", save);
    return () => {
      window.removeEventListener("pagehide", save);
      window.removeEventListener("beforeunload", save);
      window.removeEventListener("blur", save);
      save();
    };
  }, [handle]);
}
