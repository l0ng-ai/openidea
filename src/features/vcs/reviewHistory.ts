import { useCallback, useEffect, useState, useMemo, useRef } from "react";
import type { ReviewPage, ReviewRange, ReviewReason, ReviewSummary } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { childRanges, type ReviewSelection, type ReviewStep } from "./reviewSelection";
import { requestReview, type ReviewRoot } from "./reviewStore";

interface Walk {
  key: string;
  repo: string;
  range: ReviewRange;
  parents: string[];
}
interface History extends ReviewPage {
  loading?: boolean;
  error?: unknown;
}
export type ReviewRow =
  | { kind: "all"; key: string }
  | { kind: "repo"; key: string; root: ReviewRoot }
  | { kind: "note"; key: string; reason: ReviewReason }
  | { kind: "step"; key: string; step: ReviewStep }
  | { kind: "more"; key: string; walk: Walk; page?: History };

export function useReviewHistory(roots: ReviewRoot[], selection: ReviewSelection[], initialMerges?: string[]) {
  const [pages, setPages] = useState(new Map<string, History>());
  const [expanded, setExpanded] = useState(() => new Set(initialMerges));
  const [clean, setClean] = useState(new Map<string, ReviewSummary>());
  const markClean = useCallback(
    (repo: string, summary: ReviewSummary) => setClean((prev) => new Map(prev).set(repo, summary)),
    [],
  );
  const pending = useRef(new Map<string, () => void>());
  const { rows, walks, historyRows } = useMemo(() => {
    const rows: ReviewRow[] = [{ kind: "all", key: "all" }];
    const historyRows: ReviewRow[] = [];
    const ancestors = new Set(selection.flatMap(({ lead }) => lead.parents));
    const walks = new Map<string, Walk>();
    function append(repo: string, range: ReviewRange, parents: string[], summary: ReviewSummary, visible = true) {
      const add = (row: ReviewRow) => {
        historyRows.push(row);
        if (visible) rows.push(row);
      };
      const walk = { repo, range, parents, key: JSON.stringify([repo, range]) };
      walks.set(walk.key, walk);
      const page = pages.get(walk.key);
      page?.commits.forEach((commit, index) => {
        const key = (parents.at(-1) ?? repo) + "\0" + commit.id;
        const step = {
          repo,
          key,
          commit,
          index,
          parents,
          walk: walk.key,
          head: summary.head,
          mergeBase: summary.mergeBase,
        };
        add({ kind: "step", key, step });
        // Refresh must still find a selected child after its merge was collapsed.
        const showChildren = visible && expanded.has(key);
        if (showChildren || ancestors.has(key))
          for (const child of childRanges(range, commit.parents))
            append(repo, child, [...parents, key], summary, showChildren);
      });
      if (!page || page.commits.length < page.total) add({ kind: "more", key: walk.key, walk, page });
      return walk.key;
    }
    for (const root of roots) {
      const { repo, summary } = root;
      rows.push({ kind: "repo", key: repo, root });
      if (!summary) continue;
      if (summary.reason) rows.push({ kind: "note", key: repo + "\0reason", reason: summary.reason });
      const { head, mergeBase } = summary;
      const walk = head && mergeBase ? append(repo, { tip: head, exclude: [mergeBase] }, [], summary) : undefined;
      const selected = selection.some((s) => s.lead.repo === repo && (!s.lead.commit || !s.anchor.commit));
      if (!selected && (clean.get(repo) === summary || ((!mergeBase || mergeBase === head) && !summary.total)))
        continue;
      const key = repo + "\0local";
      const local: ReviewRow = {
        kind: "step",
        key,
        step: { repo, key, index: Number.MAX_SAFE_INTEGER, parents: [], commit: null, walk, head, mergeBase },
      };
      rows.push(local);
      historyRows.push(local);
    }
    return { rows, walks, historyRows };
  }, [roots, pages, expanded, clean, selection]);

  const load = (walk: Walk) => {
    const { repo, key, range } = walk;
    if (pending.current.has(key)) return;
    const previous = pages.get(key);
    const commits = previous?.commits ?? [];
    const update = (page: History) => setPages((current) => new Map(current).set(key, page));
    const waiting = { total: previous?.total ?? 1, commits };
    update({ ...waiting, loading: true });
    pending.current.set(
      key,
      requestReview(
        (id) => call(commands.vcsReviewCommits(repo, range, commits.length, id)),
        (page) => {
          pending.current.delete(key);
          update({ total: page.commits.length ? page.total : commits.length, commits: [...commits, ...page.commits] });
        },
        (error) => {
          pending.current.delete(key);
          update({ ...waiting, error });
        },
        true,
      ),
    );
  };
  if ([...pages.keys()].some((key) => !walks.has(key))) setPages(new Map([...pages].filter(([key]) => walks.has(key))));
  useEffect(() => {
    for (const [key, cancel] of pending.current)
      if (!walks.has(key)) {
        cancel();
        pending.current.delete(key);
      }
    for (const walk of walks.values()) if (!pages.has(walk.key)) load(walk);
  });
  useEffect(() => {
    const tasks = pending.current;
    return () => {
      tasks.forEach((cancel) => cancel());
      tasks.clear();
    };
  }, []);
  const toggle = (key: string) => {
    const next = new Set(expanded);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setExpanded(next);
  };
  return { rows, historyRows, expanded, toggle, load, markClean };
}
