import { useEffect, useMemo, useState, useRef } from "react";
import type { ChangedFile, ReviewFileDetail, ReviewSummary } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import type { CombinedDiffItem } from "./CombinedDiff";
import { comparisonDiffData } from "./operations";
import { reviewTarget, type ReviewSelection } from "./reviewSelection";
import { requestReview, type ReviewRoot } from "./reviewStore";
import { repoName } from "./store";

export interface ReviewEntry extends CombinedDiffItem {
  repo: string;
  file: ChangedFile;
  summary: ReviewSummary;
}

export function reviewEntries(repo: string, summary: ReviewSummary, multi: boolean): ReviewEntry[] {
  const { from, to } = summary.endpoints;
  const revision = (rev: string) => ({ rev, label: rev.slice(0, 8) });
  return (summary.files ?? []).map((file) => {
    const data = comparisonDiffData(
      { ...file, root: repo, revision: from ?? "" },
      revision(from ?? ""),
      to ? revision(to) : null,
      false,
    );
    if (data.left.type === "text" || !from)
      data.left = { type: "text", text: "", absent: true, label: "(does not exist)" };
    if (data.right.type === "text") data.right.absent = true;
    const dir = file.path.slice(0, Math.max(0, file.path.lastIndexOf("/")));
    return {
      repo,
      file,
      summary,
      data,
      key: repo + "\0" + file.path,
      detail: [multi ? repoName(repo) : "", dir].filter(Boolean).join(" / "),
    };
  });
}

interface Result {
  summary?: ReviewSummary;
  error?: unknown;
  source?: ReviewSummary;
}

export function useReviewFiles(roots: ReviewRoot[], selection: ReviewSelection[], filter: string | null) {
  const targets = useMemo(
    () => new Map(selection.map((s) => [s.lead.repo, { target: reviewTarget(s), head: s.lead.head }])),
    [selection],
  );
  const [results, setResults] = useState(new Map<string, Result>());
  const pending = useRef(new Map<string, { cancel: () => void; source?: ReviewSummary }>());
  const scopes = useMemo(
    () =>
      roots
        .filter((r) => !r.unavailable && (targets.size ? targets.has(r.repo) : !filter || filter === r.repo))
        .map((root) => {
          const selected = targets.get(root.repo);
          const target = selected?.target;
          const key = JSON.stringify([root.repo, target]);
          const result = target ? results.get(key) : root;
          const source = target?.kind === "range" && target.newest ? undefined : root.summary;
          // Keep the last worktree comparison while the new tip is being verified.
          const hold = target?.kind === "uncommitted" && source && selected?.head !== source.head;
          return { repo: root.repo, target, key, summary: result?.summary, error: result?.error, source, hold };
        }),
    [targets, filter, roots, results],
  );
  if ([...results.keys()].some((key) => !scopes.some((s) => s.key === key)))
    setResults(new Map([...results].filter(([k]) => scopes.some((s) => s.key === k))));
  useEffect(() => {
    for (const [key, { cancel, source }] of pending.current)
      if (!scopes.some((s) => s.key === key && s.source === source)) {
        cancel();
        pending.current.delete(key);
      }
    for (const { key, repo, target, source, hold } of scopes) {
      if (!target || hold || (results.has(key) && results.get(key)?.source === source) || pending.current.has(key))
        continue;
      const finish = (value: Result) => {
        pending.current.delete(key);
        setResults((prev) => new Map(prev).set(key, { ...value, source }));
      };
      pending.current.set(key, {
        source,
        cancel: requestReview(
          (id) => call(commands.vcsReviewSummary(repo, target, "files", id)),
          (summary) => finish({ summary }),
          (error) => finish({ error }),
        ),
      });
    }
  }, [scopes, results]);
  useEffect(() => {
    const tasks = pending.current;
    return () => {
      tasks.forEach(({ cancel }) => cancel());
      tasks.clear();
    };
  }, []);
  const [previous, setPrevious] = useState(scopes);
  if (
    previous.length !== scopes.length ||
    scopes.some((s, i) => previous[i]?.key !== s.key || previous[i]?.summary !== s.summary)
  )
    setPrevious(scopes);
  const entries = useMemo(
    () => previous.flatMap((s) => (s.summary ? reviewEntries(s.repo, s.summary, previous.length > 1) : [])),
    [previous],
  );
  const follow = (selected: ReviewSelection, summary: ReviewSummary) => {
    const key = JSON.stringify([selected.lead.repo, reviewTarget(selected)]);
    setResults(new Map([[key, { summary }]]));
  };
  return { scopes, entries, follow, retry: () => setResults(new Map()) };
}

interface Stats {
  details: Map<string, ReviewFileDetail>;
  errors: Map<string, unknown>;
}

// Each refresh supplies a fresh summary for just the affected root. Reuse the
// other roots' batches and the commit we just verified while following HEAD.
const detailsBySummary = new WeakMap<ReviewSummary, Map<string, ReviewFileDetail>>();

export const REVIEW_BATCH = 100;
export function readReviewDetails(
  repo: string,
  summary: ReviewSummary,
  files: ChangedFile[],
  done: (values: ReviewFileDetail[]) => void,
  fail: (error: unknown) => void,
) {
  return requestReview(
    (id) => call(commands.vcsReviewDetails(repo, summary.endpoints, files, id)),
    (values) => {
      const cached = detailsBySummary.get(summary) ?? new Map<string, ReviewFileDetail>();
      for (const value of values) cached.set(value.path, value);
      detailsBySummary.set(summary, cached);
      done(values);
    },
    fail,
    true,
  );
}

/** Read one batch at a time. A jump down the diff prioritizes the batch containing the active file. */
export function useReviewDetails(entries: ReviewEntry[], active: string | null) {
  const focus = useRef(active);
  useEffect(() => {
    focus.current = active;
  }, [active]);
  const [attempt, retry] = useState(0);
  const [stats, setStats] = useState<Stats & { entries: ReviewEntry[]; attempt: number }>();
  const cached = useMemo(() => {
    const details = new Map<string, ReviewFileDetail>();
    for (const entry of entries) {
      const value = detailsBySummary.get(entry.summary)?.get(entry.file.path);
      if (value) details.set(entry.key, value);
    }
    return { details, errors: new Map<string, unknown>(), attempt };
  }, [entries, attempt]);
  useEffect(() => {
    const batches: ReviewEntry[][] = [];
    for (const entry of entries) {
      if (cached.details.has(entry.key)) continue;
      const batch = batches.at(-1);
      if (batch && batch[0]?.repo === entry.repo && batch.length < REVIEW_BATCH) batch.push(entry);
      else batches.push([entry]);
    }
    let cancel: (() => void) | undefined;
    const details = new Map(cached.details);
    const errors = new Map<string, unknown>();
    const load = () => {
      if (!batches.length) return;
      const index = batches.findIndex((batch) => batch.some((entry) => entry.key === focus.current));
      const batch = batches.splice(Math.max(0, index), 1)[0]!;
      const { repo, summary } = batch[0]!;
      const finish = () => {
        setStats({ entries, attempt: cached.attempt, details: new Map(details), errors: new Map(errors) });
        load();
      };
      cancel = readReviewDetails(
        repo,
        summary,
        batch.map((e) => e.file),
        (values) => {
          for (const value of values) details.set(repo + "\0" + value.path, value);
          finish();
        },
        (error) => {
          errors.set(repo, error);
          finish();
        },
      );
    };
    load();
    return () => cancel?.();
  }, [entries, cached]);
  return {
    stats: stats?.entries === entries && stats.attempt === attempt ? stats : cached,
    retry: () => retry((n) => n + 1),
  };
}
