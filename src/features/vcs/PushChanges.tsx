/**
 * Push dialog: the files changed by the outgoing commits (the selected commit's, or all of
 * them), with the selected file's diff beside the tree. Double-click or Enter opens the diff in
 * its own window, as IDEA does, since the dialog is modal and small. A single commit also shows
 * its message, author and time.
 */
import { useEffect, useMemo, useState } from "react";
import type { ChangedFile, Commit, PushInspection, RevisionChange } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { Button, IconButton, Spinner, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { CommitMessageContent } from "./CommitMessageContent";
import { ComparisonTree } from "./ComparisonTree";
import { buildFileTree } from "./fileTree";
import { flatFileNodes, toLogChanges, worktreePathOf, type LogChange } from "./logChanges";
import { KIND_COLOR, dirName, fileCount } from "./model";
import styles from "./common.module.css";

const GROUP_KEY = "openidea.vcs.push.groupByDirectory";
const DETAILS_SPLIT_KEY = "openidea.vcs.push.detailsSplit";

function readGroupByDirectory(): boolean {
  try {
    return localStorage.getItem(GROUP_KEY) !== "false";
  } catch {
    return true;
  }
}

/** First-parent changes of a pull merge include files the target already has.
 * Compare the tips for the whole fast-forward push, never for a selected commit. */
export function pushChangesRange(repo: string | null, commits: readonly Commit[], inspection?: PushInspection) {
  const base =
    inspection?.state === "ready" &&
    inspection.remoteTip &&
    commits.length > 1 &&
    commits[0]?.id === inspection.localTip &&
    commits.some((c) => c.parents.length > 1)
      ? inspection.remoteTip
      : null;
  return { base, key: `${repo ?? ""}:${base ?? ""}:${commits.map((c) => c.id).join(" ")}` };
}

/**
 * `commits` newest first, as the dialog lists them (stable across renders). `onShowAll`: a single
 * commit is shown; offers going back to the changes of all outgoing commits.
 */
export function PushChanges({
  repo,
  commits,
  base,
  onShowAll,
  onSelectFile,
}: {
  repo: string | null;
  commits: readonly Commit[];
  base?: string | null;
  onShowAll?: () => void;
  onSelectFile?: (change: LogChange | null) => void;
}) {
  const [changes, setChanges] = useState<LogChange[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState<LogChange | null>(null);
  const [byDirectory, setByDirectory] = useState(readGroupByDirectory);

  useEffect(() => {
    if (!commits.length) return;
    let alive = true;
    const tip = commits[0]!;
    const single = commits.length === 1 ? tip : null;
    const load: Promise<(ChangedFile | RevisionChange)[]> = base
      ? call(commands.vcsDiffRevisions(repo, base, tip.id))
      : single
        ? call(commands.vcsCommitFiles(repo, single.id))
        : call(commands.vcsCommitsChanges(repo, commits.map((c) => c.id).reverse()));
    load
      .then((f) => alive && setChanges(toLogChanges(f, base ? { ...tip, parents: [base] } : single, repo)))
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [repo, commits, base]);

  const tree = useMemo(
    () => (!changes ? [] : byDirectory ? buildFileTree(changes, (f) => f.path) : flatFileNodes(changes, (f) => f.path)),
    [changes, byDirectory],
  );
  const toggleGrouping = () => {
    setByDirectory(!byDirectory);
    try {
      localStorage.setItem(GROUP_KEY, String(!byDirectory));
    } catch {
      /* kept for this dialog only */
    }
  };
  const count = commits.length;
  if (!count) return null;
  const files = error ? (
    <div className={styles.error}>{error}</div>
  ) : !changes ? (
    <div className={styles.empty}>
      <Spinner size={14} />
    </div>
  ) : (
    <ComparisonTree
      tree={tree}
      current={current}
      onSelect={(c) => {
        setCurrent(c);
        onSelectFile?.(c);
      }}
      diffFor={(c) => c.diff}
      filePath={worktreePathOf}
      inlineDiff={!onSelectFile}
      openOnActivate
      openDiff={(diff) => void executeAction("vcs.showDiffInNewWindow", diff)}
      getColor={(c) => KIND_COLOR[c.kind === "untracked" ? "added" : c.kind]}
      ariaLabel="Changed files"
      renderDetails={(n) =>
        n.file ? (
          byDirectory ? null : (
            <span className={styles.fileDir}>{dirName(n.file.path)}</span>
          )
        ) : (
          <span className={styles.fileDir}>{n.count}</span>
        )
      }
    />
  );
  return (
    <div className={styles.pushChanges}>
      <div className={styles.pushChangesTitle}>
        <span>
          {changes ? fileCount(changes.length) : ""}
          {count > 1 ? " " + tx`in ${count} commits` : ""}
        </span>
        {onShowAll && (
          <Button variant="ghost" size="small" onClick={onShowAll}>
            <T>Show All Commits</T>
          </Button>
        )}
        <IconButton
          icon="folder"
          size="small"
          title={tx("Group by Directory")}
          pressed={byDirectory}
          onClick={toggleGrouping}
          className={styles.pushGrouping}
        />
      </div>
      {count === 1 ? (
        <SplitGroup orientation="vertical" storageKey={DETAILS_SPLIT_KEY} className={styles.pushDetailsSplit}>
          <SplitPanel id="files" minSize="40%" defaultSize="67%" className={styles.pushDetailsPanel}>
            {files}
          </SplitPanel>
          <SplitHandle />
          <SplitPanel id="details" minSize="24%" className={styles.pushDetailsPanel}>
            <PushCommitDetails commit={commits[0]!} />
          </SplitPanel>
        </SplitGroup>
      ) : (
        files
      )}
    </div>
  );
}

/** The selected commit's full message, revision, author and time. */
function PushCommitDetails({ commit }: { commit: Commit }) {
  return (
    <section className={styles.pushCommitDetails} aria-label={tx("Commit details")}>
      <CommitMessageContent commit={commit} message={commit.message.trimEnd() || commit.summary} />
    </section>
  );
}
