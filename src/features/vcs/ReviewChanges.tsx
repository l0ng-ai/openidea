import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { ReviewFileDetail } from "@/bindings";
import { tx, txTemplate } from "@/platform/i18n";
import {
  Button,
  Checkbox,
  Icon,
  IconButton,
  List,
  ProgressBar,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  fileIconName,
} from "@/ui";
import { editorService, type EditorInput } from "@/workbench/contributions";
import { CombinedDiffView, type CombinedDiffHandle, type CombinedDiffItem } from "./CombinedDiff";
import { KIND_COLOR, baseName, dirName } from "./model";
import { errorMessage } from "./ops";
import { ReviewCommits } from "./ReviewCommits";
import { useReviewFiles, useReviewDetails, type ReviewEntry } from "./reviewFiles";
import { useReviewHistory, type ReviewRow } from "./reviewHistory";
import { readReviewPosition, restoreReview, useSaveReviewPosition } from "./reviewPosition";
import { useReviewProgress } from "./reviewProgress";
import { useReviewRefresh } from "./reviewRefresh";
import { adjacentStep, selectReview, type ReviewSelection, type ReviewStep } from "./reviewSelection";
import { openReview, refreshReview, useReviews } from "./reviewStore";
import { repoName, refreshNow } from "./store";
import styles from "./ReviewChanges.module.css";

function LineStats({ value }: { value?: Pick<ReviewFileDetail, "added" | "removed"> }) {
  if (!value) return null;
  return (
    <span className={styles.stats}>
      {!!value.added && <span className={styles.added}>+{value.added}</span>}
      {!!value.removed && <span>−{value.removed}</span>}
    </span>
  );
}

function stepName(step: ReviewStep) {
  return step.commit ? [step.commit.subject, step.commit.id.slice(0, 8)].join(" ") : tx("Uncommitted");
}

type Dir = 1 | -1;
const clip = { overflow: "hidden" } as const;

export function ReviewChanges({ input }: { input: EditorInput }) {
  const project = useReviews((s) => s.project);
  useEffect(openReview, []);
  return <Review key={project} project={project} tabKey={input.key} />;
}

function Review({ project, tabKey }: { project: string; tabKey: string }) {
  const roots = useReviews((s) => s.roots);
  const [saved, setSaved] = useState(() => readReviewPosition(project));
  const [selection, setSelection] = useState<ReviewSelection[]>([]);
  const history = useReviewHistory(
    roots,
    selection,
    saved?.ranges.flatMap((r) => r.parents),
  );
  const [filter, setFilter] = useState<string | null>(null);
  const [lead, setLead] = useState("all");
  const [active, setActive] = useState<string | null>(null);
  const [hint, setHint] = useState<{ key: string; text: string }>();
  const handle = useRef<CombinedDiffHandle>(null);
  const destination = useRef<"first" | "last" | "top" | number | null>(saved?.file ? saved.offset : null);
  const { scopes, entries, retry, follow } = useReviewFiles(saved ? [] : roots, selection, filter);
  const { stats, retry: retryDetails } = useReviewDetails(entries, active);
  const progress = useReviewProgress(entries, stats?.details);
  const loading = (!!saved && roots.length > 0) || scopes.some((s) => !s.summary?.files && !s.error);
  useSaveReviewPosition(saved || loading || !roots.length ? "" : project, filter, selection, lead, active, handle);
  const restored = saved && restoreReview(saved, roots, history.historyRows);
  useEffect(() => {
    if (restored?.more) history.load(restored.more);
  }, [history, restored]);
  if (saved && (restored === null || restored?.selection)) {
    setSaved(undefined);
    if (restored) {
      setSelection(restored.selection);
      setFilter(saved.filter);
      setLead(saved.lead);
      setActive(saved.file);
    } else {
      setHint({ key: "refresh", text: tx("The selected commits are no longer in this review. Showing All Changes.") });
    }
  }
  const errors = scopes.filter((s) => s.error);
  const [resume, setResume] = useState<Dir>();
  useReviewRefresh(selection, roots, history, entries, stats.details, progress.available, (next, notice, verified) => {
    if (verified) follow(next[0]!, verified);
    setSelection(next);
    setResume(undefined);
    setLead(next.find((s) => s.lead.key === lead)?.lead.key ?? next.at(-1)?.lead.key ?? "all");
    setHint(notice ? { key: "refresh", text: notice } : undefined);
  });
  const steps = useMemo(() => {
    const items: (ReviewStep | (Extract<ReviewRow, { kind: "more" }> & { repo: string; parents: string[] }))[] = [];
    for (const row of history.rows) {
      if (row.kind === "step") items.push(row.step);
      if (row.kind === "more") items.push({ ...row, repo: row.walk.repo, parents: row.walk.parents });
    }
    return items;
  }, [history.rows]);
  const single =
    selection.length === 1 && selection[0]!.anchor.key === selection[0]!.lead.key ? selection[0]!.lead : undefined;
  const byKey = useMemo(() => new Map(entries.map((e) => [e.key, e])), [entries]);
  const change = (next: ReviewSelection[], key: string, repo: string | null = null, dir?: Dir) => {
    setSaved(undefined);
    setSelection(next);
    setResume(undefined);
    setLead(key);
    setFilter(repo);
    setHint(undefined);
    progress.reset();
    setActive(null);
    destination.current = dir === 1 ? "first" : dir === -1 ? "last" : "top";
  };
  if (
    (filter && !roots.some((r) => r.repo === filter && !r.unavailable)) ||
    selection.some((s) => !roots.some((r) => r.repo === s.lead.repo && !r.unavailable))
  ) {
    setFilter(null);
    setSelection([]);
    setLead("all");
    setResume(undefined);
    if (selection.length)
      setHint({ key: "refresh", text: tx("The selected commits are no longer in this review. Showing All Changes.") });
  }
  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(undefined), 4000);
    return () => clearTimeout(timer);
  }, [hint]);
  useLayoutEffect(() => {
    const edge = destination.current;
    if (edge === null || loading || saved) return;
    destination.current = null;
    if (typeof edge === "number") {
      if (active && byKey.has(active)) handle.current?.reveal(active, edge);
      else if (entries[0]) handle.current?.reveal(entries[0].key);
      return;
    }
    const file = edge === "last" ? entries.at(-1) : entries[0];
    if (file) handle.current?.reveal(file.key, edge === "top" ? undefined : edge);
  }, [entries, loading, saved, active, byKey]);
  const confirm = (key: string, repo?: string) => {
    if (key === hint?.key) {
      setHint(undefined);
      return true;
    }
    const name = repo ? repoName(repo) : "";
    setHint({
      key,
      text: repo ? tx`Press again to continue in ${name}` : tx("Press again to continue to the adjacent commit"),
    });
    return false;
  };
  const adjacent = (dir: Dir) => {
    if (selection.length && !single) return;
    return adjacentStep(filter ? steps.filter((s) => s.repo === filter) : steps, single, dir);
  };
  const move = (dir: Dir, check: boolean) => {
    if (check && !single) return;
    const next = adjacent(dir);
    if (!next) return;
    if (check && !confirm(next.key, next.repo !== single?.repo ? next.repo : undefined)) return;
    if ("kind" in next) {
      setHint(undefined);
      setResume(dir);
      history.load(next.walk);
      return;
    }
    change([{ anchor: next, lead: next }], next.key, null, dir);
  };
  useEffect(() => {
    if (!resume) return;
    const next = adjacent(resume);
    if (next && "kind" in next && next.page?.loading) return;
    const frame = requestAnimationFrame(() => {
      if (!next || ("kind" in next && next.page?.error)) setResume(undefined);
      else move(resume, false);
    });
    return () => cancelAnimationFrame(frame);
  });
  const select = (row: ReviewRow, e: KeyboardEvent | MouseEvent) => {
    if (row.kind === "note") return;
    if (row.kind === "more") {
      history.load(row.walk);
      return;
    }
    if (row.kind === "repo") {
      change([], row.key, row.root.repo);
      return;
    }
    if (row.kind === "all") {
      change([], row.key);
      return;
    }
    const next = selectReview(selection, row.step, e);
    if (next === selection) {
      setHint({ key: "selection", text: tx("Select one continuous range per repository.") });
      return;
    }
    change(next, next.some((s) => s.lead === row.step) ? row.key : (next.at(-1)?.lead.key ?? "all"));
  };
  const fileRows = useMemo(() => {
    const list: (ReviewEntry | string)[] = [];
    let repo = "";
    for (const entry of entries) {
      if (scopes.length > 1 && repo !== entry.repo) list.push(entry.repo);
      repo = entry.repo;
      list.push(entry);
    }
    return list;
  }, [entries, scopes.length]);
  const show = (item: ReviewEntry | string | undefined) => {
    if (!item || typeof item === "string") return;
    setActive(item.key);
    setHint(undefined);
    handle.current?.reveal(item.key);
  };
  const checkbox = (entry: ReviewEntry, header = false) => (
    <Checkbox
      className={styles.viewed}
      label={header ? <span className={styles.viewedText}>{tx("Viewed")}</span> : undefined}
      aria-label={header ? tx("Viewed") : tx`Viewed: ${entry.file.path}`}
      checked={progress.viewed.has(entry.key)}
      disabled={!progress.available.has(entry.key)}
      onChange={(checked) => progress.mark(entry, checked)}
    />
  );
  const headerEnd = ({ key }: CombinedDiffItem) => (
    <>
      <LineStats value={stats?.details.get(key)} />
      {checkbox(byKey.get(key)!, true)}
    </>
  );
  const total = useMemo(() => {
    if (!stats || stats.details.size !== entries.length || loading || errors.length) return;
    let added = 0,
      removed = 0;
    for (const value of stats.details.values()) {
      if (value.added === null || value.removed === null) return;
      added += value.added;
      removed += value.removed;
    }
    return { added, removed };
  }, [stats, entries.length, loading, errors.length]);
  const title = filter
    ? repoName(filter)
    : single
      ? [repoName(single.repo), stepName(single)].join(" · ")
      : selection.length
        ? tx("Selected Changes")
        : tx("All Changes");
  const empty = !roots.length
    ? tx("No Git repositories")
    : loading && !restored?.failed
      ? tx("Loading…")
      : errors.length || restored?.failed
        ? tx("Could not load changes")
        : tx("No changes");
  const commits = (
    <ReviewCommits
      history={history}
      active={lead}
      selection={selection}
      select={select}
      changeBase={(repo, base) => {
        setSaved(undefined);
        if (selection.some((s) => s.lead.repo === repo)) change([], repo, repo);
        refreshReview(repo, base);
      }}
    />
  );
  const files = (
    <div className={styles.pane}>
      {errors.map((s) => (
        <div className={styles.failure} key={s.key} role="alert">
          <span className={styles.name} title={txTemplate(errorMessage(s.error))}>
            {repoName(s.repo)} · {txTemplate(errorMessage(s.error))}
          </span>
          <Button size="small" onClick={() => (s.target ? retry() : refreshReview(s.repo))}>
            Retry
          </Button>
        </div>
      ))}
      {stats &&
        [...stats.errors].map(([repo, error]) => (
          <div className={styles.failure} key={repo} role="alert">
            <span className={styles.name} title={txTemplate(errorMessage(error))}>
              {repoName(repo)} · {txTemplate(errorMessage(error))}
            </span>
            <Button size="small" onClick={retryDetails}>
              Retry
            </Button>
          </div>
        ))}
      <List
        className={styles.list}
        aria-label={tx("Changed Files")}
        items={fileRows}
        getKey={(item) => (typeof item === "string" ? item : item.key)}
        isSection={(item) => typeof item === "string"}
        renderSection={(item) => (
          <>
            <Icon name="folder" />
            <strong>{repoName(String(item))}</strong>
          </>
        )}
        activeIndex={fileRows.findIndex((item) => typeof item !== "string" && item.key === active)}
        onActiveChange={(i) => show(fileRows[i])}
        onActivate={(item, _, e) => {
          if (e.type === "keydown") show(item);
        }}
        renderItem={(item) =>
          typeof item === "string" ? null : (
            <>
              <span onMouseDown={(e) => e.stopPropagation()} className={styles.check}>
                {checkbox(item)}
              </span>
              <Icon name={fileIconName(item.file.path)} />
              <span className={styles.file} style={{ color: KIND_COLOR[item.file.kind] }} title={item.data.path}>
                {baseName(item.file.path)}
              </span>
              <span className={styles.dir}>{dirName(item.file.path)}</span>
              <LineStats value={stats?.details.get(item.key)} />
            </>
          )
        }
        empty={empty}
      />
      {entries.length > 0 && (
        <div className={styles.progress}>
          <span className={styles.meta}>{tx`${progress.viewed.size} of ${entries.length} viewed`}</span>
          <ProgressBar aria-label={tx("Viewed")} className={styles.bar} value={progress.viewed.size / entries.length} />
        </div>
      )}
    </div>
  );
  const sidebar = (
    <SplitGroup orientation="vertical" storageKey="openidea.vcs.review.commits">
      <SplitPanel id="commits" defaultSize="42%" minSize={72} style={clip} className={styles.pane}>
        {commits}
      </SplitPanel>
      <SplitHandle aria-label="Commits" />
      <SplitPanel id="files" minSize={72} style={clip} className={styles.pane}>
        {files}
      </SplitPanel>
    </SplitGroup>
  );
  const toolbar = (
    <div className={styles.tools}>
      <IconButton
        size="small"
        icon="refresh"
        title="Refresh"
        disabled={roots.some((r) => r.loading)}
        onClick={() => {
          if (roots.some((r) => r.unavailable)) void refreshNow();
          roots.forEach((r) => refreshReview(r.repo));
          retry();
        }}
      />
      <IconButton
        size="small"
        icon="chevron-left"
        title="Previous Commit"
        disabled={!!resume || !adjacent(-1)}
        onClick={() => move(-1, false)}
      />
      <IconButton
        size="small"
        icon="chevron-right"
        title="Next Commit"
        disabled={!!resume || !adjacent(1)}
        onClick={() => move(1, false)}
      />
      <span className={styles.name} title={title}>
        {title}
      </span>
      <LineStats value={total} />
    </div>
  );
  return (
    <div className={styles.review}>
      <CombinedDiffView
        items={entries}
        tabKey={tabKey}
        handle={handle}
        toolbarStart={toolbar}
        toolbarNavigation="differences"
        files={{ content: sidebar, label: tx("Changed Files"), storageKey: "openidea.vcs.review.files" }}
        onClose={() => void editorService().closeInput?.(tabKey)}
        collapsed={progress.collapsed}
        onCollapsedChange={progress.changeFolds}
        onActiveChange={setActive}
        canMove={(from, to) => byKey.get(from)?.repo === byKey.get(to)?.repo || confirm(to, byKey.get(to)?.repo)}
        headerEnd={headerEnd}
        onBoundary={(dir) => move(dir, true)}
        empty={empty}
      />
      {hint && (
        <div role="status" className={styles.hint}>
          {hint.text}
        </div>
      )}
    </div>
  );
}
