import { useState, useEffect, type KeyboardEvent, type MouseEvent } from "react";
import type { ReviewReason } from "@/bindings";
import { tx, txTemplate } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Button, Icon, IconButton, List, Spinner } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { errorMessage } from "./ops";
import { ReviewBase } from "./ReviewBase";
import type { ReviewRow, useReviewHistory } from "./reviewHistory";
import { includesStep, visibleStepIndex, type ReviewSelection, type ReviewStep } from "./reviewSelection";
import { refreshReview, requestReview, reviewCount, useReviews } from "./reviewStore";
import { refreshNow, repoName } from "./store";
import styles from "./ReviewChanges.module.css";

/** List consumes Enter for its active row. Keep native activation on a focused row button. */
function buttonKey(e: KeyboardEvent) {
  if (e.key === "Enter") e.stopPropagation();
}

function reasonText(reason: ReviewReason) {
  switch (reason) {
    case "unborn":
      return tx("No commits yet. Showing uncommitted changes.");
    case "detached":
      return tx("Detached HEAD. Showing uncommitted changes.");
    case "missingBase":
      return tx("Choose a base branch to include commits.");
    case "noCommonAncestor":
      return tx("No common ancestor. Choose another base branch.");
    case "onBase":
      return tx("On the base branch. Showing uncommitted changes.");
  }
}

function CommitCount({
  step,
  markClean,
}: {
  step: ReviewStep;
  markClean: ReturnType<typeof useReviewHistory>["markClean"];
}) {
  const [value, setValue] = useState<number>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const { repo, commit } = step;
  const all = useReviews((s) => (commit ? undefined : s.roots.find((r) => r.repo === repo)?.summary));
  const shared = all && (!all.mergeBase || all.mergeBase === all.head) ? all.total : undefined;
  useEffect(() => {
    if (shared !== undefined || (!commit && !all?.files)) return;
    const target = commit
      ? ({ kind: "range", oldest: commit.id, newest: commit.id } as const)
      : ({ kind: "uncommitted" } as const);
    return requestReview(
      (id) => call(commands.vcsReviewSummary(repo, target, "count", id)),
      (summary) => {
        if (!summary.total && all) markClean(repo, all);
        setValue(summary.total);
      },
      (e) => setError(errorMessage(e)),
      true,
    );
  }, [repo, commit, attempt, all, shared, markClean]);
  if (error)
    return (
      <IconButton
        icon="refresh"
        size="small"
        title={txTemplate(error)}
        aria-label="Retry"
        onKeyDown={buttonKey}
        onClick={(e) => {
          e.stopPropagation();
          setError("");
          setAttempt((a) => a + 1);
        }}
      />
    );
  return <span className={styles.meta}>{shared ?? value}</span>;
}

export function ReviewCommits({
  history,
  selection,
  active,
  select,
  changeBase,
}: {
  history: ReturnType<typeof useReviewHistory>;
  selection: ReviewSelection[];
  active: string;
  select: (row: ReviewRow, e: KeyboardEvent | MouseEvent) => void;
  changeBase: (repo: string, base: string) => void;
}) {
  const { rows, expanded, toggle } = history;
  const count = useReviews(reviewCount);
  const [picker, setPicker] = useState<{ anchor: HTMLElement; repo: string }>();
  const root = useReviews((s) => s.roots.find((r) => r.repo === picker?.repo));
  const render = (row: ReviewRow) => {
    switch (row.kind) {
      case "all":
        return (
          <>
            <Icon name="diff" />
            <span className={styles.name}>{tx("All Changes")}</span>
            <span className={styles.meta}>{count}</span>
          </>
        );
      case "repo": {
        const { repo, summary, error, unavailable, loading } = row.root;
        const name = repoName(repo);
        const reason = summary?.reason;
        const message = unavailable
          ? tx`Repository ${name} is unavailable`
          : error
            ? txTemplate(errorMessage(error))
            : "";
        return (
          <>
            <Icon name="folder" />
            <strong className={styles.name} title={repo}>
              {name}
            </strong>
            {loading && <Spinner size={14} />}
            {message ? (
              <>
                <span className={styles.error} title={message}>
                  {message}
                </span>
                <IconButton
                  icon="refresh"
                  title="Retry"
                  onKeyDown={buttonKey}
                  size="small"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (unavailable) void refreshNow();
                    else refreshReview(repo);
                  }}
                />
              </>
            ) : (
              summary && (
                <>
                  {reason !== "unborn" && reason !== "detached" && (
                    <Button
                      size="small"
                      variant="ghost"
                      className={styles.base}
                      disabled={loading}
                      aria-haspopup="dialog"
                      onKeyDown={buttonKey}
                      aria-expanded={picker?.repo === repo}
                      aria-label={tx`Choose base branch for ${name}`}
                      title={summary.base ?? tx("Choose Base Branch")}
                      onClick={(e) => {
                        e.stopPropagation();
                        setPicker({ anchor: e.currentTarget, repo });
                      }}
                    >
                      <span className={styles.name}>{summary.base ?? tx("Choose Base Branch")}</span>
                      <Icon name="chevron-down" size={12} />
                    </Button>
                  )}
                  <span className={styles.meta}>{summary.total}</span>
                </>
              )
            )}
          </>
        );
      }
      case "note": {
        const note = row.reason && reasonText(row.reason);
        return (
          <span className={styles.note} tabIndex={0}>
            {note}
          </span>
        );
      }
      case "more": {
        const error = row.page?.error ? txTemplate(errorMessage(row.page.error)) : undefined;
        return (
          <span className={styles.name} title={error}>
            {error ? [error, tx("Retry")].join(" · ") : row.page?.loading ? tx("Loading…") : tx("Load More Commits")}
          </span>
        );
      }
      case "step": {
        const { step } = row;
        const { commit } = step;
        const label = commit ? commit.subject || commit.id.slice(0, 8) : tx("Uncommitted");
        return (
          <>
            <span className={styles.indent} style={{ width: Math.min(5, step.parents.length + 1) * 12 }} />
            {commit && commit.parents.length > 1 ? (
              <IconButton
                icon={expanded.has(step.key) ? "chevron-down" : "chevron-right"}
                aria-expanded={expanded.has(step.key)}
                onKeyDown={buttonKey}
                title={expanded.has(step.key) ? "Collapse Merge" : "Expand Merge"}
                size="small"
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(step.key);
                }}
              />
            ) : (
              <Icon name={commit ? "commit" : "edit"} />
            )}
            <span className={styles.name} title={commit ? label + " · " + commit.id : label}>
              {label}
            </span>
            <CommitCount step={step} markClean={history.markClean} />
          </>
        );
      }
    }
  };
  return (
    <>
      <List
        items={rows}
        getKey={(row) => row.key}
        aria-label={tx("Commits")}
        className={styles.list}
        isSection={(row) => row.kind === "note"}
        sectionHeight={useRowHeight(52)}
        renderSection={render}
        activeIndex={visibleStepIndex(rows, active, selection.find(({ lead }) => lead.key === active)?.lead.parents)}
        isSelected={(row) => row.kind === "step" && selection.some((s) => includesStep(s, row.step))}
        onSelect={(index, e) => select(rows[index]!, e)}
        onActivate={(row, _, e) => {
          if (e.type === "keydown") select(row, e);
        }}
        renderItem={render}
        overscan={1}
      />
      {picker && root && (
        <ReviewBase
          root={root}
          anchor={picker.anchor}
          close={() => setPicker(undefined)}
          choose={(base) => {
            setPicker(undefined);
            changeBase(root.repo, base);
          }}
        />
      )}
    </>
  );
}
