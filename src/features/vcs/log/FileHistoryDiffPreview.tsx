import type { Commit } from "@/bindings";
import { EmptyState, Spinner, T } from "@/ui";
import { useEffect, useState } from "react";
import styles from "../GitLog.module.css";
import { historyFileChanges, type LogChange } from "../logChanges";
import { useGitLog } from "../logStore";
import { commitKey, commitRepo } from "../multiRoot";
import { useVcsKind } from "../store";
import { ChangePreview, loadLogChanges } from "./CommitDetails";
import { useReadOnlyLog } from "./logHooks";

/**
 * IDEA's file history diff preview (FileHistoryPanel's FrameDiffPreview): the selected
 * revision's change to the file, beside the revisions and their details.
 */
export function FileHistoryDiffPreview({ commits, target }: { commits: Commit[]; target: string }) {
  const selection = useGitLog((s) => s.selection);
  const commit = selection.length === 1 ? commits.find((c) => commitKey(c) === selection[0]) : undefined;
  const commitRoot = commit ? commitRepo(commit) : null;
  const kind = useVcsKind(commitRoot);
  const readOnly = useReadOnlyLog();
  const key = commit ? `${commitKey(commit)}\0${kind}\0${target}` : null;
  const [result, setResult] = useState<{ key: string; change?: LogChange; error?: string } | null>(null);

  useEffect(() => {
    if (!commit || !key) return;
    let alive = true;
    loadLogChanges([commit], { kind, commitRoot, readOnly, fromParents: false, parentIndex: -1 })
      .then((all) => alive && setResult({ key, change: historyFileChanges(commit, target, all)[0] }))
      .catch((e: unknown) => alive && setResult({ key, error: e instanceof Error ? e.message : String(e) }));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!commit)
    return (
      <EmptyState>
        <T>Select a commit to view changes</T>
      </EmptyState>
    );
  if (result?.key !== key)
    return (
      <div className={styles.message}>
        <Spinner size={12} />
      </div>
    );
  if (result.error) return <div className={styles.message}>{result.error}</div>;
  if (!result.change)
    return (
      <EmptyState>
        <T>No changes</T>
      </EmptyState>
    );
  return <ChangePreview change={result.change} />;
}
