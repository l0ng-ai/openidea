/**
 * A task's Changes editor tab: its changed files in a tree beside one scrolling diff of
 * them all, with the actions on the task's work (accept, rollback).
 */
import { firstTurn } from "../historyPage";
import { useFileAnswers } from "./fileAnswers";
import type { AgentAcceptOutcome, AgentChange, AgentCommit, AgentRecordedChange, AgentTask } from "@/bindings";
import { onEditorEvent } from "@/editor/api";
import { CombinedDiffView, type CombinedDiffHandle, type CombinedDiffItem } from "@/features/vcs/CombinedDiff";
import { commitFileDiffData, diffInput, openDiff, withChain, type DiffData } from "@/features/vcs/diffInput";
import { useDiffSource } from "@/features/vcs/diffSource";
import { errorMessage } from "@/features/vcs/errorMessage";
import { repositoryPath } from "@/features/vcs/repositoryPaths";
import { useFormFactor } from "@/platform/formFactor";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { isMacHost, macStroke, normalizeBinding, shortcutLabel, strokeOf } from "@/platform/keymap";
import { isSameOrInside } from "@/platform/paths";
import { basename, dirname, relativeDir, useProject } from "@/platform/project";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  type MenuItem,
  Select,
  showContextMenu,
  Spinner,
  T,
  Tabs,
  Tree,
} from "@/ui";
import { ChangedFileIcon } from "@/ui/ChangedFileIcon";
import { editorService, notifications, type EditorInput } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import styles from "../Session.module.css";
import compareStyles from "../ParallelComparison.module.css";
import { setChangesOptions, useChangesOptions, type ChangesScope } from "../changesOptions";
import { attemptDisplayLabel } from "../compareModel";
import { formatSentAt } from "../conversation";
import { branchLabel, CHANGES_KIND, changesKey, isBusy, turnNumbers } from "../model";
import { deriveRecordedChangesFromEntries, recordedPathKey } from "../recordedChanges";
import {
  type AcceptedFile,
  acceptChanges,
  refreshChanges,
  refreshSinceStartChanges,
  rollbackChanges,
  scheduleChanges,
  sendAgentDiffComments,
  unacceptChanges,
  useAgents,
} from "../store";
import { AgentDiffReviewActions } from "../AgentDiffReview";
import {
  agentChangeReviewContextData,
  clearAgentDiffComments,
  matchesDiffScope,
  useAgentDiffComments,
  type AgentDiffBaseScope,
  type AgentDiffComment,
} from "../diffReviewComments";
import {
  buildRollbackOverlapWarning,
  collectOverlappingSiblingTasks,
  type RollbackSiblingTask,
} from "../rollbackOverlap";
import {
  claudeWorktreeLabel,
  isReadOnlyChange,
  isWorktreeSession,
  sameClaudeWorktree,
  sameFolder,
} from "../worktreePath";

/**
 * Current branch of the project's repository for a local-checkout task (`status` is
 * `null` otherwise); followed as git changes, since the agent or the user may switch it.
 */
export function useLocalHead(status: AgentTask["status"] | null, root: string | null): string | null {
  const [head, setHead] = useState<string | null>(null);
  const local = status !== null;
  useEffect(() => {
    if (!local) return;
    let live = true;
    const load = () =>
      void call(commands.vcsBranchInfo(root)).then(
        (b) => live && setHead(b.head ?? b.headCommit?.slice(0, 8) ?? null),
        () => live && setHead(null),
      );
    load();
    const off = onIdeEvent("vcsChanged", load);
    return () => {
      live = false;
      off();
    };
  }, [local, status, root]);
  return local ? head : null;
}

const NO_PATHS: readonly string[] = [];

const KIND_COLOR: Partial<Record<AgentChange["kind"], string>> = {
  added: "var(--vcs-added)",
  untracked: "var(--vcs-untracked)",
  modified: "var(--vcs-modified)",
  renamed: "var(--vcs-modified)",
  deleted: "var(--vcs-deleted)",
  conflicted: "var(--vcs-conflict)",
};

/** What a task's changes look like as the options show them: the files, commits, and recorded edits. */
export function useTaskChanges(id: string) {
  // Grouping needs commits of the task's own: local checkouts keep the flat list.
  const task = useAgents((s) => s.tasks.get(id));
  const projectRoot = useProject((s) => s.project?.root ?? null);
  const grouped = useChangesOptions((s) => s.groupByCommit) && !!task && isWorktreeSession(task, projectRoot);
  const sinceStart = useAgents((s) => s.changes.get(id));
  const review = useAgents((s) => s.groupedChanges.get(id));
  const recorded = useAgents((s) => s.recordedChanges.get(id));
  const changes = (grouped ? review?.uncommitted : sinceStart) ?? null;
  const commits = (grouped ? review?.commits : undefined) ?? NO_COMMITS;
  const fromStart = (grouped ? review?.fromStart : undefined) ?? NO_PATHS;
  const dropsEarlierEdits = (grouped ? review?.dropsEarlierEdits : undefined) ?? NO_PATHS;
  return { grouped, changes, commits, recorded, fromStart, dropsEarlierEdits };
}

const NO_COMMITS: readonly AgentCommit[] = [];

/**
 * Reads the task's changes once the project's agents are connected, and again as its checkout
 * changes. The watcher reports every repository under the project, so the main checkout and other
 * tasks' worktrees would otherwise re-read this task's changes for nothing. A worktree's gitdir is
 * `<project>/.git/worktrees/<slug>`, outside the worktree itself: the watcher only reports the
 * project there, so that is the root its events match.
 */
export function useChangesRefresh(id: string) {
  const connected = useAgents((s) => s.loaded);
  const task = useAgents((s) => s.tasks.get(id));
  const projectRoot = useProject((s) => s.project?.root ?? null);
  const isWorktree = !!task && isWorktreeSession(task, projectRoot);
  const refreshRoot = isWorktree ? (task.projectRoot ?? projectRoot) : (task?.cwd ?? null);
  useEffect(() => {
    if (connected) void refreshChanges(id);
  }, [id, connected, isWorktree]);
  useEffect(() => {
    if (!connected) return;
    return onIdeEvent("vcsChanged", (e) => {
      if (!refreshRoot || (!isSameOrInside(refreshRoot, e.root) && !isSameOrInside(e.root, refreshRoot))) return;
      scheduleChanges(id);
    });
  }, [id, connected, refreshRoot]);
  const worktree = isWorktree ? task.cwd : null;
  useEffect(() => {
    if (!worktree) return;
    // Nor is a file saved there reported.
    return onEditorEvent((e) => {
      if (e.type === "docSaved" && isSameOrInside(e.path, worktree)) scheduleChanges(id);
    });
  }, [id, worktree]);
}

/** Shows the task's Changes tab: a new tab the first time, where it already is after that. */
export function openTaskChanges(task: string) {
  void editorService().openInput({ kind: CHANGES_KIND, key: changesKey(task), data: { task } }, { focus: true });
}

const NO_ITEMS: readonly CombinedDiffItem[] = [];

const NO_SELECTION: ReadonlySet<string> = new Set();

const NO_COMMENTS: readonly AgentDiffComment[] = [];

/** A row of the Changes pane: a group, a commit, a repository, or a file. */
type ChangeRow =
  | {
      key: string;
      type: "group";
      label: "Uncommitted" | "Committed" | "Recorded edits";
      count: number;
      added: number;
      removed: number;
      children: ChangeRow[];
    }
  | { key: string; type: "commit"; commit: AgentCommit; children: ChangeRow[] }
  | { key: string; type: "repo"; root: string; children: ChangeRow[] }
  | { key: string; type: "file"; change: AgentChange; commit?: AgentCommit }
  | { key: string; type: "recorded"; recorded: AgentRecordedChange };

/** `files` under a row per repository, when the task changed files in several or in a nested Claude worktree. */
function byRepository(files: ChangeRow[], prefix: string, projectRoot?: string | null): ChangeRow[] {
  const roots = new Map<string, ChangeRow[]>();
  for (const f of files) {
    const root = f.type === "file" ? f.change.repo : null;
    if (!root) return files;
    roots.set(root, [...(roots.get(root) ?? []), f]);
  }
  const onlyRoot = roots.size === 1 ? [...roots.keys()][0]! : null;
  const singleClaudeWorktree =
    onlyRoot !== null &&
    claudeWorktreeLabel(onlyRoot) !== null &&
    (!projectRoot || (!sameFolder(onlyRoot, projectRoot) && !sameClaudeWorktree(onlyRoot, projectRoot)));
  if (roots.size < 2 && !singleClaudeWorktree) return files;
  return [...roots].map(([root, children]) => ({
    key: `${prefix}repo:${root}`,
    type: "repo" as const,
    root,
    children,
  }));
}

/** The keys of the repository rows, at the top or in a group: shown open. */
function repositoryKeys(rows: readonly ChangeRow[]): string[] {
  return rows
    .flatMap((r) => (r.type === "group" ? r.children : [r]))
    .flatMap((r) => (r.type === "repo" ? [r.key] : []));
}

function statsOf(changes: readonly AgentChange[]) {
  return changes.reduce((n, c) => ({ added: n.added + c.added, removed: n.removed + c.removed }), {
    added: 0,
    removed: 0,
  });
}

function recordedStatsOf(changes: readonly AgentRecordedChange[]) {
  return changes.reduce((n, c) => ({ added: n.added + c.added, removed: n.removed + c.removed }), {
    added: 0,
    removed: 0,
  });
}

function recordedGroupRow(recorded: readonly AgentRecordedChange[]): ChangeRow {
  return {
    key: "group:recorded",
    type: "group",
    label: "Recorded edits",
    count: recorded.length,
    ...recordedStatsOf(recorded),
    children: recorded.map((item) => ({ key: `recorded:${item.path}`, type: "recorded" as const, recorded: item })),
  };
}

function changeRows(
  uncommitted: readonly AgentChange[],
  commits: readonly AgentCommit[],
  grouped: boolean,
  extraRecorded: readonly AgentRecordedChange[] = [],
  projectRoot?: string | null,
): ChangeRow[] {
  if (!grouped && !extraRecorded.length)
    return byRepository(
      uncommitted.map((change) => ({ key: change.path, type: "file" as const, change })),
      "",
      projectRoot,
    );
  const roots: ChangeRow[] = [];
  if (uncommitted.length) {
    roots.push({
      key: "group:uncommitted",
      type: "group",
      label: "Uncommitted",
      count: uncommitted.length,
      ...statsOf(uncommitted),
      children: byRepository(
        uncommitted.map((change) => ({ key: `uncommitted:${change.path}`, type: "file" as const, change })),
        "uncommitted:",
        projectRoot,
      ),
    });
  }
  if (grouped && commits.length) {
    const files = commits.flatMap((commit) => commit.files);
    roots.push({
      key: "group:committed",
      type: "group",
      label: "Committed",
      count: commits.length,
      ...statsOf(files),
      children: commits.map((commit) => ({
        key: `commit:${commit.id}`,
        type: "commit",
        commit,
        children: commit.files.map((change) => ({
          key: `commit:${commit.id}:${change.path}`,
          type: "file",
          change,
          commit,
        })),
      })),
    });
  }
  if (extraRecorded.length) {
    roots.push(recordedGroupRow(extraRecorded));
  }
  return roots;
}

function indexChangeRows(rows: readonly ChangeRow[], out = new Map<string, ChangeRow>()): Map<string, ChangeRow> {
  for (const row of rows) {
    out.set(row.key, row);
    if (row.type !== "file" && row.type !== "recorded") indexChangeRows(row.children, out);
  }
  return out;
}

type LeafChangeRow = Extract<ChangeRow, { type: "file" } | { type: "recorded" }>;

function leafRowsOf(rows: readonly ChangeRow[]): LeafChangeRow[] {
  const seen = new Set<string>();
  const out: LeafChangeRow[] = [];
  const walk = (row: ChangeRow) => {
    if (row.type === "file" || row.type === "recorded") {
      if (seen.has(row.key)) return;
      seen.add(row.key);
      out.push(row);
      return;
    }
    row.children.forEach(walk);
  };
  rows.forEach(walk);
  return out;
}

function rowPath(row: LeafChangeRow): string {
  return row.type === "file" ? row.change.path : row.recorded.path;
}

function copyPaths(paths: readonly string[], kind: "absolute" | "name"): boolean {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    values.push(kind === "name" ? basename(path) : path);
  }
  if (!values.length) return false;
  void writeClipboardText(values.join("\n"));
  return true;
}

function copyChangeRowPaths(rows: readonly ChangeRow[], kind: "absolute" | "name"): boolean {
  return copyPaths(leafRowsOf(rows).map(rowPath), kind);
}

function jumpablePaths(rows: readonly ChangeRow[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const leaf of leafRowsOf(rows)) {
    if (leaf.type === "file" && leaf.change.kind === "deleted") continue;
    const p = rowPath(leaf);
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

function rollbackOverlapTask(task: Pick<AgentTask, "id"> & Partial<RollbackSiblingTask>): RollbackSiblingTask {
  const stored = useAgents.getState().tasks.get(task.id);
  return {
    id: task.id,
    cwd: task.cwd ?? stored?.cwd ?? "",
    title: task.title ?? stored?.title ?? task.id,
    automation: task.automation ?? stored?.automation ?? null,
  };
}

async function confirmTaskRollback(
  task: Pick<AgentTask, "id"> & Partial<RollbackSiblingTask>,
  relPaths: readonly string[],
  body: ReactNode,
): Promise<boolean> {
  const overlapTask = rollbackOverlapTask(task);
  const overlapping = await collectOverlappingSiblingTasks(
    overlapTask,
    relPaths,
    useAgents.getState().tasks.values(),
    (id) => call(commands.agentChanges(id, null)),
  );
  const overlapWarning = buildRollbackOverlapWarning(overlapping, relPaths.length);
  return confirm({
    title: "Rollback Changes",
    message: (
      <>
        {body}
        {overlapWarning ? <p>{overlapWarning}</p> : null}
      </>
    ),
    ok: "Rollback",
    icon: "warning",
    ...(overlapping.length > 0 ? { focusCancel: true } : {}),
  });
}

export function ChangesTab({ input }: { input: EditorInput }) {
  const id = (input.data as { task: string }).task;
  const task = useAgents((s) => s.tasks.get(id));
  if (!task) return <EmptyState title="This agent task no longer exists" />;
  return <TaskChanges key={id} task={task} tabKey={input.key} />;
}

function TaskChanges({ task, tabKey }: { task: AgentTask; tabKey: string }) {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  useChangesRefresh(task.id);
  const {
    grouped: groupedView,
    changes: taskChanges,
    commits: taskCommits,
    recorded: taskRecorded,
    fromStart,
    dropsEarlierEdits,
  } = useTaskChanges(task.id);
  const scope = useChangesOptions((s) => s.scope);
  const lastTurn = useAgents((s) => s.turnChanges.get(task.id));
  const entries = useAgents((s) => s.entries.get(task.id));
  const recorded = useMemo(
    () => taskRecorded ?? (entries ? deriveRecordedChangesFromEntries(entries, task.cwd) : []),
    [taskRecorded, entries, task.cwd],
  );
  const expired = task.expiredCheckpoints;
  const turnCount = useMemo(
    () => (expired && entries ? firstTurn(entries) + turnNumbers(entries).size : 0),
    [entries, expired],
  );
  const rollbackExpired = scope === "turn" ? !!expired?.turns && turnCount <= expired.turns : !!expired?.baseline;
  const project = useProject((s) => s.project);
  const isWorktree = isWorktreeSession(task, project?.root);
  const head = useLocalHead(
    !isWorktree ? task.status : null,
    project?.workspace ? (task.projectRoot ?? project.root) : null,
  );
  const changes = scope === "turn" ? (lastTurn ?? null) : taskChanges;
  const commits = scope === "turn" ? NO_COMMITS : taskCommits;
  const extraRecorded = useMemo(() => {
    if (scope !== "task" || changes === null || !recorded.length) return [];
    const covered = new Set<string>();
    for (const c of changes) covered.add(recordedPathKey(c.path));
    for (const commit of commits) {
      for (const f of commit.files) covered.add(recordedPathKey(f.path));
    }
    return recorded.filter((r) => !covered.has(recordedPathKey(r.path)));
  }, [scope, changes, commits, recorded]);
  const showingRecorded =
    scope === "task" && changes !== null && changes.length === 0 && commits.length === 0 && extraRecorded.length > 0;
  const grouped = groupedView && scope === "task" && !showingRecorded;
  // The views key their rows differently, and list different changes: a selection doesn't carry over.
  const view =
    scope === "turn"
      ? "turn"
      : showingRecorded
        ? "recorded"
        : extraRecorded.length
          ? grouped
            ? "grouped-recorded"
            : "flat-recorded"
          : grouped
            ? "grouped"
            : "flat";
  const [selection, setSelection] = useState<{
    view: string;
    keys: ReadonlySet<string>;
  }>(() => ({
    view,
    keys: NO_SELECTION,
  }));
  const selected = selection.view === view ? selection.keys : NO_SELECTION;
  const setSelected = (keys: ReadonlySet<string>) => setSelection({ view, keys });
  const rows = useMemo(
    () =>
      showingRecorded
        ? extraRecorded.map((item): ChangeRow => ({ key: `recorded:${item.path}`, type: "recorded", recorded: item }))
        : changeRows(changes ?? [], commits, grouped, extraRecorded, task.projectRoot ?? project?.root),
    [showingRecorded, extraRecorded, changes, commits, grouped, task.projectRoot, project?.root],
  );
  const rowByKey = useMemo(() => indexChangeRows(rows), [rows]);
  // Running, the task is published again with every token count: its diffs only need these fields.
  const { id: taskId, base, isolation, branch, cwd, projectRoot } = task;
  const diffTask = useMemo(
    () => ({ id: taskId, base, isolation, branch, cwd, projectRoot }),
    [taskId, base, isolation, branch, cwd, projectRoot],
  );
  // Only non-read-only working files roll back; commits, recorded history, and read-only rows don't.
  // The files of a commit only say so when the local checkout has them as they are now.
  const [rollbackable, answered] = useMemo(() => {
    const [own, all] = [new Map<string, AgentChange>(), new Map<string, AgentChange>()];
    const walk = (row: ChangeRow) => {
      if (row.type === "file") {
        const working = !row.commit && !isReadOnlyChange(diffTask, row.change, project?.root);
        if (working) own.set(row.key, row.change);
        if (working || (row.commit && row.change.accept?.accepted)) all.set(row.key, row.change);
      } else if (row.type !== "recorded") row.children.forEach(walk);
    };
    rows.forEach(walk);
    return [own, all];
  }, [rows, diffTask, project?.root]);
  const hasReadOnlyChanges = Boolean(changes?.some((c) => isReadOnlyChange(task, c, project?.root)));
  const showRollback = !hasReadOnlyChanges || rollbackable.size > 0;
  // Selection keys that no longer name a working file (a commit's file, a stale row) don't count.
  const picked = [...selected].flatMap((key) => rollbackable.get(key) ?? []);
  const added = showingRecorded
    ? recorded.reduce((n, c) => n + c.added, 0)
    : (changes?.reduce((n, c) => n + c.added, 0) ?? 0);
  const removed = showingRecorded
    ? recorded.reduce((n, c) => n + c.removed, 0)
    : (changes?.reduce((n, c) => n + c.removed, 0) ?? 0);
  const rollback = async (explicit?: readonly AgentChange[]) => {
    const targetList = explicit ?? (picked.length ? picked : [...rollbackable.values()]);
    const count = targetList.length;
    if (!count || rollbackExpired) return;
    const dropping = grouped ? targetList.filter((c) => dropsEarlierEdits.includes(c.relPath)) : [];
    const droppingNames = dropping.map((c) => c.relPath).join(", ");
    const relPathsForOverlap = targetList.map((c) => c.relPath);
    const ok = await confirmTaskRollback(
      task,
      relPathsForOverlap,
      <>
        <p>
          {count === 1
            ? tx`Roll back the changes to ${basename(targetList[0]!.path)}?`
            : tx`Roll back the changes to ${count} files?`}
        </p>
        <p>
          {scope === "turn"
            ? tx(
                "They go back to how they were when the last turn started. Edits of yours made to them since then are lost too.",
              )
            : grouped
              ? dropping.length
                ? tx("They go back to the last commit; changes made after it are lost.")
                : tx(
                    "They go back to the last commit; changes made after it are lost. Uncommitted edits from before the task are kept.",
                  )
              : task.isolation === "worktree"
                ? tx("They go back to how they were when the task started, in the task's worktree.")
                : tx(
                    "They go back to how they were when the task started. Edits of yours made to them since then are lost too; edits from before the task are kept.",
                  )}
        </p>
        {dropping.length > 0 && (
          <p>{tx`Edits from before the task that the last commit doesn't have are lost too: ${droppingNames}.`}</p>
        )}
      </>,
    );
    if (!ok) return;
    try {
      const relPaths = explicit
        ? explicit.map((c) => c.relPath)
        : picked.length || hasReadOnlyChanges
          ? targetList.map((c) => c.relPath)
          : null;
      await rollbackChanges(task.id, relPaths, scope === "turn" ? "lastTurn" : grouped ? "group" : "sinceStart");
      for (const c of targetList) mark(c.path, null);
      setSelected(new Set());
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Cannot roll back the changes"),
        body: e instanceof Error ? e.message : String(e),
      });
    }
  };
  const accept = async (explicit?: readonly AgentChange[]) => {
    // Accepting brings over the task's whole work, committed or not: grouping and the last turn
    // only change the listing.
    const files = explicit ?? (picked.length ? picked : null);
    const done =
      grouped || scope === "turn"
        ? await acceptTaskFile(task, files && files.map((c) => c.relPath))
        : await acceptFiles(task, files ?? changes ?? []);
    if (done) setSelected(new Set());
  };
  const taskComments = useAgentDiffComments((s) => s.comments.get(taskId) ?? NO_COMMENTS);
  const workingBaseScope: AgentDiffBaseScope = scope === "turn" ? "lastTurn" : grouped ? "head" : "sinceStart";
  const countComments = useCallback(
    (path: string, commit: string | null, baseScope: AgentDiffBaseScope | null) =>
      taskComments.filter((c) => matchesDiffScope(c, path, commit, baseScope)).length,
    [taskComments],
  );
  const accepts = task.isolation === "worktree";
  const items = useDiffItems(diffTask, rows, grouped, scope, fromStart);
  const diff = useRef<CombinedDiffHandle>(null);
  const treeWrapRef = useRef<HTMLDivElement>(null);
  const copies = useAgents((s) => s.copies);
  const copying = useMemo(() => copies.filter((copy) => copy.task === taskId), [copies, taskId]);
  const busy = task.status === "starting" || task.status === "running" || copying.length > 0;
  const section = useRef<HTMLElement>(null);
  const { kept, folded, fileActions, mark } = useFileAnswers({
    task: taskId,
    on: !isWorktree || accepts,
    changes: answered,
    items,
    diff,
    scroll: () => section.current?.querySelector<HTMLElement>("[data-combined-scroll]"),
    rollback: (change) => rollback([change]),
    rollbackDisabled: rollbackExpired || busy,
    accept: accepts ? (change, text) => acceptFiles(task, [change], text) : undefined,
    acceptDisabled: busy,
    copying,
  });
  const treeCtxRef = useRef({ rollback, accept, busy, rollbackExpired, scope, changes, grouped, fromStart });
  useLayoutEffect(() => {
    treeCtxRef.current = { rollback, accept, busy, rollbackExpired, scope, changes, grouped, fromStart };
  });
  const fileRowDiff = useCallback(
    async (fileRow: Extract<ChangeRow, { type: "file" }>): Promise<DiffData> => {
      const ctx = treeCtxRef.current;
      if (fileRow.commit) {
        const commit = fileRow.commit;
        const idx = Math.max(
          0,
          commit.files.findIndex((f) => f.path === fileRow.change.path),
        );
        await ensureTaskRepo(diffTask);
        return withChain(
          commit.files.map((f) => commitFileDiff(diffTask, commit, f)),
          idx,
        );
      }
      if (ctx.grouped) {
        const list = ctx.changes ?? [fileRow.change];
        const idx = Math.max(
          0,
          list.findIndex((f) => f.path === fileRow.change.path),
        );
        await ensureTaskRepo(
          diffTask,
          list.map((f) => f.repo),
        );
        return withChain(
          list.map((f) => uncommittedDiffData(diffTask, f, ctx.fromStart)),
          idx,
        );
      }
      const { changes: liveChanges, turnChanges } = useAgents.getState();
      const listed = (ctx.scope === "turn" ? turnChanges : liveChanges).get(diffTask.id) ?? [];
      const changed = listed.map((change) => change.path);
      const paths = changed.includes(fileRow.change.path) ? changed : [fileRow.change.path];
      const kinds = new Map(listed.map((change) => [change.path, change.kind]));
      const diffs = await Promise.all(paths.map((file) => changeDiffData(diffTask, file, ctx.scope, kinds.get(file))));
      return withChain(diffs, Math.max(0, paths.indexOf(fileRow.change.path)));
    },
    [diffTask],
  );
  const openFileRowDiff = useCallback(
    (fileRow: Extract<ChangeRow, { type: "file" }>) => {
      void fileRowDiff(fileRow).then((data) => openDiff(data));
    },
    [fileRowDiff],
  );
  useDiffSource(treeWrapRef, {
    diff: async () => {
      const selRows = [...selected].map((k) => rowByKey.get(k)).filter((r): r is ChangeRow => !!r);
      const leaf = leafRowsOf(selRows)[0];
      if (!leaf) return null;
      if (leaf.type === "file") return fileRowDiff(leaf);
      if (!leaf.recorded.hasBefore) return null;
      const recordedList = (useAgents.getState().recordedChanges.get(diffTask.id) ?? []).filter((c) => c.hasBefore);
      const paths = recordedList.some((c) => c.path === leaf.recorded.path)
        ? recordedList.map((c) => c.path)
        : [leaf.recorded.path];
      return withChain(
        paths.map((file) => recordedChangeDiffData(diffTask, file)),
        Math.max(0, paths.indexOf(leaf.recorded.path)),
      );
    },
  });
  // Memoized like the diffs: a task update (every token count while it runs) mustn't render every row again.
  const loading = changes === null;
  const fileTree = useMemo(
    () =>
      loading ? (
        <Spinner />
      ) : (
        <div
          ref={treeWrapRef}
          className={styles.changesTreeWrap}
          onKeyDown={(e) => {
            if (e.defaultPrevented) return;
            // IDEA: Ctrl+C copies the file names, Ctrl+Shift+C the absolute paths (#1877).
            const stroke = strokeOf(e.nativeEvent);
            const copy = stroke && normalizeBinding(macStroke(stroke));
            if (copy === "Meta+C" || copy === "Shift+Meta+C") {
              e.preventDefault();
              e.stopPropagation();
              const selRows = [...selected].map((k) => rowByKey.get(k)).filter((r): r is ChangeRow => !!r);
              copyChangeRowPaths(selRows, copy === "Meta+C" ? "name" : "absolute");
            }
          }}
        >
          <Tree<ChangeRow>
            key={view}
            aria-label="Changed files"
            roots={rows}
            getKey={(n) => n.key}
            getLabel={(n) =>
              n.type === "file"
                ? basename(n.change.path)
                : n.type === "recorded"
                  ? basename(n.recorded.path)
                  : n.type === "commit"
                    ? n.commit.summary
                    : n.type === "repo"
                      ? (claudeWorktreeLabel(n.root) ?? basename(n.root))
                      : n.label
            }
            getChildren={(n) => (n.type === "file" || n.type === "recorded" ? undefined : n.children)}
            isExpandable={(n) => n.type !== "file" && n.type !== "recorded" && n.children.length > 0}
            defaultExpanded={[
              ...(grouped || extraRecorded.length ? ["group:uncommitted", "group:committed", "group:recorded"] : []),
              ...repositoryKeys(rows),
            ]}
            activateExpandable={(n) => n.type === "commit"}
            selected={selected}
            onSelectionChange={(sel, lead, reason) => {
              setSelection({ view, keys: sel });
              if (reason === "contextMenu") return;
              // The diff follows the tree: a row shows its first file.
              if (lead?.type === "recorded") {
                if (lead.recorded.hasBefore) diff.current?.reveal(lead.key);
                return;
              }
              const first = lead && firstFile(lead);
              if (first) diff.current?.reveal(first);
            }}
            onActivate={(n) => {
              if (n.type === "recorded") {
                if (n.recorded.hasBefore) diff.current?.reveal(n.key);
                else void editorService().openFile(n.recorded.path, { focus: true });
                return;
              }
              const first = firstFile(n);
              if (first) diff.current?.reveal(first);
            }}
            onJumpToSource={(n) => {
              const selRows = [...selected].map((k) => rowByKey.get(k)).filter((r): r is ChangeRow => !!r);
              const targets = selRows.some((r) => r.key === n.key) ? selRows : [n];
              for (const path of jumpablePaths(targets)) void editorService().openFile(path, { focus: true });
            }}
            onContextMenu={(n, sel, e) => {
              if (!n) return;
              const selRows = [...sel].map((k) => rowByKey.get(k)).filter((r): r is ChangeRow => !!r);
              const targets = selRows.some((r) => r.key === n.key) ? selRows : [n];
              const leaves = leafRowsOf(targets);
              if (!leaves.length) return;
              const ctx = treeCtxRef.current;

              if (targets.length === 1 && n.type === "recorded") {
                const menuItems: MenuItem[] = [];
                if (n.recorded.hasBefore) {
                  menuItems.push({
                    id: "view-before",
                    label: "View Before Task",
                    icon: "history",
                    run: () => void openRecordedChangeDiff(diffTask, n.recorded.path),
                  });
                }
                menuItems.push(
                  {
                    id: "open-file",
                    label: "Open File",
                    icon: "file",
                    run: () => void editorService().openFile(n.recorded.path, { focus: true }),
                  },
                  { kind: "separator" },
                  {
                    id: "copy-path",
                    label: "Copy Path",
                    icon: "copy",
                    run: () => copyChangeRowPaths(targets, "absolute"),
                  },
                  {
                    id: "copy-name",
                    label: "Copy File Name",
                    icon: "copy",
                    run: () => copyChangeRowPaths(targets, "name"),
                  },
                );
                showContextMenu(e, menuItems);
                return;
              }

              const menuItems: MenuItem[] = [];
              if (targets.length === 1 && n.type === "file") {
                const fileRow = n;
                menuItems.push({
                  id: "show-diff",
                  label: "Show Diff",
                  icon: "diff",
                  shortcut: shortcutLabel("vcs.showDiff"),
                  run: () => openFileRowDiff(fileRow),
                });
              }

              const sources = jumpablePaths(targets);
              menuItems.push(
                {
                  id: "jump-to-source",
                  label: "Jump to Source",
                  icon: "edit-source",
                  shortcut: "F4",
                  disabled: sources.length === 0,
                  run: () => {
                    for (const path of sources) void editorService().openFile(path, { focus: true });
                  },
                },
                { kind: "separator" },
                {
                  id: "copy-path",
                  label: "Copy Path",
                  icon: "copy",
                  run: () => copyChangeRowPaths(targets, "absolute"),
                },
                {
                  id: "copy-name",
                  label: "Copy File Name",
                  icon: "copy",
                  run: () => copyChangeRowPaths(targets, "name"),
                },
              );

              const workingTargets = leaves.flatMap((leaf) =>
                leaf.type === "file" && !leaf.commit ? [leaf.change] : [],
              );
              const rollbackTargets = workingTargets.filter(
                (change) => !isReadOnlyChange(diffTask, change, project?.root),
              );
              if (workingTargets.length && (diffTask.isolation === "worktree" || rollbackTargets.length > 0)) {
                menuItems.push({ kind: "separator" });
                if (diffTask.isolation === "worktree") {
                  menuItems.push({
                    id: "accept-changes",
                    label: "Accept Changes…",
                    icon: "check",
                    disabled: ctx.busy,
                    run: () => void ctx.accept(workingTargets),
                  });
                }
                if (rollbackTargets.length > 0) {
                  menuItems.push({
                    id: "rollback-changes",
                    label: "Rollback…",
                    icon: "revert",
                    disabled: ctx.rollbackExpired || ctx.busy,
                    run: () => void ctx.rollback(rollbackTargets),
                  });
                }
              }

              showContextMenu(e, menuItems);
            }}
            renderNode={(n) => {
              if (n.type === "recorded") {
                const dir = relativeDir(diffTask.cwd, n.recorded.path);
                const commentsOnFile = countComments(n.recorded.path, null, "beforeTask");
                return (
                  <span className={styles.change} title={n.recorded.relPath}>
                    <ChangedFileIcon path={n.recorded.path} />
                    <span className={styles.changeName}>{basename(n.recorded.path)}</span>
                    <span className={styles.changeDir}>{dir}</span>
                    {commentsOnFile > 0 && (
                      <span
                        className={styles.changeComments}
                        title={
                          commentsOnFile === 1
                            ? tx("1 comment")
                            : tx("{count} comments").replace("{count}", String(commentsOnFile))
                        }
                      >
                        <Icon name="review-comment" size={12} />
                        {commentsOnFile}
                      </span>
                    )}
                    <span className={styles.changeStat}>
                      {n.recorded.added > 0 && <span className={styles.added}>+{n.recorded.added}</span>}{" "}
                      {n.recorded.removed > 0 && <span className={styles.removed}>−{n.recorded.removed}</span>}
                    </span>
                  </span>
                );
              }
              if (n.type === "group") {
                return (
                  <span className={styles.changeGroup}>
                    <span className={styles.changeGroupName}>
                      {n.label === "Uncommitted" ? (
                        <T>Uncommitted</T>
                      ) : n.label === "Committed" ? (
                        <T>Committed</T>
                      ) : (
                        <T>Recorded edits</T>
                      )}
                    </span>
                    <span className={styles.muted}>
                      {n.label === "Committed"
                        ? tx(n.count === 1 ? "1 commit" : "{count} commits").replace("{count}", String(n.count))
                        : `${n.count} ${tx(n.count === 1 ? "file" : "files")}`}
                    </span>
                    <span className={styles.changeStat}>
                      {n.added > 0 && <span className={styles.added}>+{n.added}</span>}{" "}
                      {n.removed > 0 && <span className={styles.removed}>−{n.removed}</span>}
                    </span>
                  </span>
                );
              }
              if (n.type === "repo") {
                const files = n.children.flatMap((c) => (c.type === "file" ? [c.change] : []));
                const stats = statsOf(files);
                return (
                  <span className={styles.changeGroup} title={n.root}>
                    <Icon name="folder" size={14} />
                    <span className={styles.changeGroupName}>{claudeWorktreeLabel(n.root) ?? basename(n.root)}</span>
                    <span
                      className={styles.muted}
                    >{`${files.length} ${tx(files.length === 1 ? "file" : "files")}`}</span>
                    <span className={styles.changeStat}>
                      {stats.added > 0 && <span className={styles.added}>+{stats.added}</span>}{" "}
                      {stats.removed > 0 && <span className={styles.removed}>−{stats.removed}</span>}
                    </span>
                  </span>
                );
              }
              if (n.type === "commit") {
                const stats = statsOf(n.commit.files);
                return (
                  <span className={styles.changeCommit} title={n.commit.message}>
                    <Icon name="commit" size={14} />
                    <span className={styles.changeCommitHash}>{n.commit.shortId}</span>
                    <span className={styles.changeCommitSummary}>{n.commit.summary}</span>
                    {n.commit.timeMs != null && (
                      <span className={styles.changeCommitTime}>{formatSentAt(n.commit.timeMs)}</span>
                    )}
                    <span className={styles.changeStat}>
                      {stats.added > 0 && <span className={styles.added}>+{stats.added}</span>}{" "}
                      {stats.removed > 0 && <span className={styles.removed}>−{stats.removed}</span>}
                    </span>
                  </span>
                );
              }
              const commentsOnFile = countComments(
                n.change.path,
                n.commit?.id ?? null,
                n.commit ? null : workingBaseScope,
              );
              return (
                <span className={styles.change} title={n.change.relPath}>
                  <ChangedFileIcon
                    path={n.change.kind === "deleted" ? null : n.change.path}
                    name={basename(n.change.path)}
                  />
                  <span className={styles.changeName} style={{ color: KIND_COLOR[n.change.kind] }}>
                    {basename(n.change.path)}
                  </span>
                  <span className={styles.changeDir}>{changeDir(diffTask, n.change)}</span>
                  {commentsOnFile > 0 && (
                    <span
                      className={styles.changeComments}
                      title={
                        commentsOnFile === 1
                          ? tx("1 comment")
                          : tx("{count} comments").replace("{count}", String(commentsOnFile))
                      }
                    >
                      <Icon name="review-comment" size={12} />
                      {commentsOnFile}
                    </span>
                  )}
                  {kept.has(n.change.path) && (!n.commit || n.change.accept?.accepted) && (
                    <Icon name="check" size={12} label={accepts ? "Accepted" : "Kept"} className={styles.muted} />
                  )}
                  <span className={styles.changeStat}>
                    {n.change.added > 0 && <span className={styles.added}>+{n.change.added}</span>}{" "}
                    {n.change.removed > 0 && <span className={styles.removed}>−{n.change.removed}</span>}
                  </span>
                </span>
              );
            }}
          />
        </div>
      ),
    [
      loading,
      view,
      rows,
      rowByKey,
      grouped,
      extraRecorded.length,
      selected,
      diffTask,
      openFileRowDiff,
      countComments,
      workingBaseScope,
      project?.root,
      accepts,
      kept,
    ],
  );
  const changeScope = (id: string) => {
    if (id === scope) return;
    setChangesOptions({ scope: id === "turn" ? "turn" : "task" });
    void refreshChanges(task.id);
  };
  const scopes = [
    { id: "task", label: "Whole Task" },
    { id: "turn", label: "Last Turn" },
  ];
  const comparisonBase = grouped ? "HEAD" : (head ?? task.base);
  type ReviewAction = {
    icon: string;
    label: string;
    disabled?: boolean;
    run: () => void;
  };
  const actions: ReviewAction[] = [];
  if (task.isolation === "worktree") {
    actions.push({
      icon: "check",
      label: picked.length ? "Accept Selected Changes…" : "Accept All Changes…",
      disabled: (!changes?.length && !commits.length) || busy,
      run: () => void accept(),
    });
    if (task.applied)
      actions.push({
        icon: "diff-revert",
        label: "Undo Accept",
        disabled: busy,
        run: () => {
          void unacceptChanges(task.id)
            .then((out) => {
              if (out.skipped.length) {
                const skippedNames = out.skipped.map((s) => s.path).join(", ");
                notifications().notify({
                  level: "warning",
                  title: tx("Reverted accepted changes, some files kept"),
                  body: tx`You changed them yourself, revert them by hand: ${skippedNames}.`,
                });
              } else {
                notifications().notify({
                  level: "info",
                  title: tx("Reverted accepted changes"),
                });
              }
            })
            .catch((e: unknown) =>
              notifications().notify({
                level: "error",
                title: tx("Cannot revert accepted changes"),
                body: e instanceof Error ? e.message : String(e),
              }),
            );
        },
      });
  }
  const rollbackAction = {
    icon: "revert",
    label: rollbackExpired
      ? "File rollback is unavailable because this checkpoint expired."
      : picked.length
        ? "Rollback Selected Changes…"
        : "Rollback All Changes…",
    disabled: rollbackExpired || !rollbackable.size || busy,
    run: () => void rollback(),
  };
  const refreshAction: ReviewAction = {
    icon: "refresh",
    label: "Refresh",
    run: () => void refreshChanges(task.id),
  };
  const commentCount = taskComments.length;
  const canSendComments = commentCount > 0 && task.status !== "archived";
  const sendCommentsLabel =
    commentCount === 1 ? tx("Send 1 comment") : tx("Send {count} comments").replace("{count}", String(commentCount));
  const discardComments = async () => {
    const ok = await confirm({
      title: "Discard Comments",
      message:
        commentCount === 1
          ? tx("Discard the queued comment?")
          : tx("Discard all {count} queued comments?").replace("{count}", String(commentCount)),
      ok: "Discard",
      icon: "warning",
    });
    if (ok) clearAgentDiffComments(task.id, { keepDrafts: true });
  };
  const phoneCommentActions: MenuItem[] = canSendComments
    ? [
        {
          id: "send-review-comments",
          icon: "send",
          label: sendCommentsLabel,
          verbatim: true,
          run: () => sendAgentDiffComments(task.id),
        },
        {
          id: "discard-review-comments",
          icon: "trash",
          label: "Discard Comments",
          danger: true,
          run: () => void discardComments(),
        },
        { kind: "separator" },
      ]
    : [];
  const grouping: MenuItem[] =
    isWorktree && scope === "task"
      ? [
          { kind: "header", label: "Group By" },
          {
            id: "groupByCommit",
            label: "Commit",
            checked: grouped,
            run: () => {
              setChangesOptions({ groupByCommit: !grouped });
              void refreshChanges(task.id);
            },
          },
        ]
      : [];
  return (
    <section ref={section} className={styles.changes} aria-label={tx("Changes")}>
      <CombinedDiffView
        key={view}
        items={items ?? NO_ITEMS}
        tabKey={tabKey}
        handle={diff}
        fileActions={fileActions}
        folded={folded}
        empty={
          items === null ? (
            <Spinner />
          ) : showingRecorded ? (
            rollbackExpired ? (
              <T>File rollback is unavailable because this checkpoint expired.</T>
            ) : (
              <T>Pre-task snapshots are unavailable. Select a file to open it.</T>
            )
          ) : scope === "turn" ? (
            <T>The last turn changed no files</T>
          ) : (
            <T>No changes yet</T>
          )
        }
        toolbarStart={
          <>
            {phone ? (
              <Select
                variant="ghost"
                aria-label="Changes to show"
                className={styles.phoneScope}
                value={scope}
                onChange={changeScope}
                options={scopes.map(({ id, label }) => ({ value: id, label }))}
              />
            ) : (
              <Tabs
                variant="compact"
                aria-label="Changes to show"
                activeId={scope}
                onSelect={changeScope}
                items={scopes}
              />
            )}
            {(phone || scope === "turn" || showingRecorded || comparisonBase) && (
              <span className={styles.changesSummary}>
                {scope === "turn"
                  ? !phone && <T>Since the last turn started</T>
                  : showingRecorded
                    ? !phone && <T>Recorded edits</T>
                    : comparisonBase && (
                        <span className={styles.changesBase} title={comparisonBase}>
                          <T>vs</T> {comparisonBase}
                        </span>
                      )}
                {((changes && changes.length > 0) || (showingRecorded && (added > 0 || removed > 0))) && (
                  <span className={styles.changeStat}>
                    {added > 0 && <span className={styles.added}>+{added}</span>}{" "}
                    {removed > 0 && <span className={styles.removed}>−{removed}</span>}
                  </span>
                )}
              </span>
            )}
          </>
        }
        phoneActions={
          phone
            ? [
                ...phoneCommentActions,
                refreshAction,
                ...actions,
                ...grouping,
                ...(showRollback ? [{ kind: "separator" as const }, { ...rollbackAction, danger: true }] : []),
              ]
            : undefined
        }
        toolbarEnd={
          <>
            <AgentDiffReviewActions taskId={task.id} />
            {[...actions, ...(showRollback ? [rollbackAction] : []), refreshAction].map((action) => (
              <IconButton
                key={action.icon}
                size="small"
                icon={action.icon}
                title={action.label}
                disabled={action.disabled}
                onClick={action.run}
              />
            ))}
            {grouping.length > 0 && (
              <IconButton
                size="small"
                icon="eye"
                title="View Options"
                aria-haspopup="menu"
                onClick={(e) => showContextMenu(e, grouping)}
              />
            )}
          </>
        }
        files={{ content: fileTree, label: tx("Resize changed files"), storageKey: "openidea.agents.changesTab.files" }}
      />
    </section>
  );
}

/** What a task's diffs are built from. */
type DiffTask = Pick<AgentTask, "id" | "base" | "isolation" | "branch" | "cwd"> & {
  projectRoot?: AgentTask["projectRoot"];
};

/** Key of the first file row at or under `row`: what the diff scrolls to for it. */
function firstFile(row: ChangeRow): string | null {
  if (row.type === "file") return row.key;
  if (row.type === "recorded") return row.recorded.hasBefore ? row.key : null;
  for (const child of row.children) {
    const key = firstFile(child);
    if (key) return key;
  }
  return null;
}

/** The diff-backed file rows under `rows`, in tree order (collapsed ones included). */
function fileRows(rows: readonly ChangeRow[]): Extract<ChangeRow, { type: "file" } | { type: "recorded" }>[] {
  return rows.flatMap((r) =>
    r.type === "file" ? [r] : r.type === "recorded" ? (r.recorded.hasBefore ? [r] : []) : fileRows(r.children),
  );
}

/**
 * The diff of every file row, keyed like the rows. Since the task started (or the last turn),
 * the left side is the base the backend kept; grouped, `HEAD` (for the files `fromStart`, how the
 * task found them) or the commit's parent. A file whose diff is unchanged keeps its object, so its block doesn't load again as the task works.
 */
function useDiffItems(
  task: DiffTask,
  rows: readonly ChangeRow[],
  grouped: boolean,
  scope: ChangesScope,
  fromStart: readonly string[],
): CombinedDiffItem[] | null {
  const [items, setItems] = useState<CombinedDiffItem[] | null>(null);
  const previous = useRef(new Map<string, CombinedDiffItem>());
  useEffect(() => {
    let live = true;
    const files = fileRows(rows);
    const detail = (row: (typeof files)[number]) => {
      if (row.type === "recorded") return relativeDir(task.cwd, row.recorded.path);
      const dir = changeDir(task, row.change);
      return row.commit ? [row.commit.shortId, dir].filter(Boolean).join(" · ") : dir;
    };
    const build = async (): Promise<CombinedDiffItem[]> => {
      if (grouped) {
        const repos = files.flatMap((row) => (row.type === "file" && row.change.repo ? [row.change.repo] : []));
        await ensureTaskRepo(task, repos);
      }
      return Promise.all(
        files.map(async (row) => {
          if (row.type === "recorded") {
            return {
              key: row.key,
              data: recordedChangeDiffData(task, row.recorded.path),
              detail: detail(row),
            };
          }
          const data = row.commit
            ? commitFileDiff(task, row.commit, row.change)
            : grouped
              ? uncommittedDiffData(task, row.change, fromStart)
              : await changeDiffData(task, row.change.path, scope, row.change.kind);
          return { key: row.key, data, detail: detail(row) };
        }),
      );
    };
    void build().then((next) => {
      if (!live) return;
      const kept = next.map((item) => {
        const before = previous.current.get(item.key);
        return before && diffInput(before.data).key === diffInput(item.data).key && before.detail === item.detail
          ? before
          : item;
      });
      // Unchanged, the list keeps its array too: a new one renders every block again.
      setItems((before) =>
        before && before.length === kept.length && kept.every((item, i) => item === before[i]) ? before : kept,
      );
      previous.current = new Map(kept.map((item) => [item.key, item]));
    });
    return () => {
      live = false;
    };
  }, [task, rows, grouped, scope, fromStart]);
  return items;
}

/** The folder of a changed file, as the tree names it. */
function changeDir(task: Pick<AgentTask, "cwd">, change: AgentChange): string {
  if (!change.repo) return relativeDir(task.cwd, change.path);
  if (claudeWorktreeLabel(change.repo)) {
    const insideRepo = relativeDir(change.repo, change.path);
    if (insideRepo !== change.path) return insideRepo;
  }
  return change.relPath.includes("/") ? dirname(change.relPath) : "";
}

/** Diff of `path` between the task's start (or its last turn's) and now. */
async function changeDiffData(
  task: DiffTask,
  path: string,
  scope: ChangesScope,
  kind?: AgentChange["kind"],
): Promise<DiffData> {
  const baseLabel = scope === "turn" ? tx("Before Last Turn") : (task.base ?? "Base");
  const windowRoot = useProject.getState().project?.root ?? null;
  const right = isWorktreeSession(task, windowRoot) && task.branch ? branchLabel(task.branch) : "Working tree";
  // A file the task added or deleted has one side only, shown alone.
  const added = kind === "added" || kind === "untracked";
  let left: DiffData["left"];
  if (added) {
    left = { type: "text", text: "", label: baseLabel, absent: true };
  } else if (scope === "turn") {
    // The last turn can change while the diff is open. Keep its snapshot for the whole chain.
    const base = await call(commands.agentBaseText(task.id, path, "lastTurn")).then(
      (text) => ({ text: text ?? "" }),
      (error) => ({ text: "", error: errorMessage(error) }),
    );
    left = { type: "text", label: baseLabel, ...base };
  } else {
    left = { type: "agentBase", task: task.id, label: baseLabel };
  }
  return {
    path,
    left,
    right:
      kind === "deleted"
        ? { type: "text", text: "", label: right, absent: true }
        : { type: "file", path, label: right },
    title: `${basename(path)} (${baseLabel} ↔ ${right})`,
    context: agentChangeReviewContextData(task.id, {
      baseScope: scope === "turn" ? "lastTurn" : "sinceStart",
      deleted: kind === "deleted",
    }),
  };
}

/** Diff of `path` between its pre-task snapshot (`.before/` or `base_commit`) and the file on disk. */
function recordedChangeDiffData(task: Pick<AgentTask, "id">, path: string): DiffData {
  const baseLabel = tx("Before Task");
  const right = "Working tree";
  return {
    path,
    left: { type: "agentBase", task: task.id, label: baseLabel, beforeTask: true },
    right: { type: "file", path, label: right },
    title: `${basename(path)} (${baseLabel} ↔ ${right})`,
    context: agentChangeReviewContextData(task.id, { baseScope: "beforeTask" }),
  };
}

/** Opens the diff of a recorded edited file between its pre-task snapshot and the current file on disk. */
export async function openRecordedChangeDiff(task: Pick<AgentTask, "id">, path: string) {
  const recorded = (useAgents.getState().recordedChanges.get(task.id) ?? []).filter((c) => c.hasBefore);
  const paths = recorded.some((c) => c.path === path) ? recorded.map((c) => c.path) : [path];
  const diffs = paths.map((file) => recordedChangeDiffData(task, file));
  await openDiff(withChain(diffs, paths.indexOf(path)));
}

/** Opens the diff of `path` between the task's start (or its last turn's) and now. */
export async function openChangeDiff(task: DiffTask, path: string, scope: ChangesScope = "task") {
  const { changes, turnChanges } = useAgents.getState();
  const listed = (scope === "turn" ? turnChanges : changes).get(task.id) ?? [];
  const changed = listed.map((change) => change.path);
  const paths = changed.includes(path) ? changed : [path];
  const kinds = new Map(listed.map((change) => [change.path, change.kind]));
  const diffs = await Promise.all(paths.map((file) => changeDiffData(task, file, scope, kinds.get(file))));
  await openDiff(withChain(diffs, paths.indexOf(path)));
}

/** Confirms and rolls back a single changed file for `task` back to task start. */
export async function rollbackTaskFile(
  task: Pick<AgentTask, "id" | "isolation">,
  relPaths: string | readonly string[],
): Promise<boolean> {
  const paths = typeof relPaths === "string" ? [relPaths] : [...relPaths];
  if (!paths.length) return false;
  const ok = await confirmTaskRollback(
    task,
    paths,
    <>
      <p>
        {paths.length === 1
          ? tx`Roll back the changes to ${basename(paths[0]!)}?`
          : tx`Roll back the changes to ${paths.length} files?`}
      </p>
      <p>
        {task.isolation === "worktree"
          ? tx("They go back to how they were when the task started, in the task's worktree.")
          : tx(
              "They go back to how they were when the task started. Edits of yours made to them since then are lost too; edits from before the task are kept.",
            )}
      </p>
    </>,
  );
  if (!ok) return false;
  try {
    await rollbackChanges(task.id, paths, "sinceStart");
    return true;
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx("Cannot roll back the changes"),
      body: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}

/** What came of an accept: of the files left alone, the first few by the host's reason. */
export function acceptNotice({ accepted, skipped }: AgentAcceptOutcome) {
  if (!skipped.length) return { level: "info" as const, title: tx("Changes accepted") };
  const left = [...new Set(skipped.map((s) => s.reason))].map((reason) => {
    const paths = skipped.flatMap((s) => (s.reason === reason ? [s.path] : []));
    const more = paths.length > 5 ? ` … (+${paths.length - 5})` : "";
    return `${paths.slice(0, 5).join(", ")}${more}: ${tx(reason)}`;
  });
  const title = tx(accepted.length ? "Changes accepted, some files kept" : "Cannot accept the changes");
  return { level: "warning" as const, title, body: left.join("\n") };
}

/**
 * Accepts the files named, or all, with everything the task changed in them as it is at the click:
 * the lists kept for the page may be older, or of another comparison.
 */
export const acceptTaskFile = (task: Pick<AgentTask, "id">, relPaths: string | readonly string[] | null) =>
  acceptFiles(task, async () => {
    const listed = new Map((await call(commands.agentChanges(task.id, null))).map((c) => [c.relPath, c]));
    return [relPaths ?? [...listed.keys()]].flat().map((relPath) => listed.get(relPath) ?? { relPath });
  });

/**
 * Confirms and copies files from a worktree task into the local checkout as their `rows` show them;
 * whether all were. `text`: what the diff shows of the only one, `null` for none.
 */
async function acceptFiles(
  task: Pick<AgentTask, "id">,
  rows: readonly AcceptedFile[] | (() => Promise<readonly AcceptedFile[]>),
  text?: string | null,
): Promise<boolean> {
  try {
    const files = typeof rows === "function" ? await rows() : rows;
    if (!files.length) {
      notifications().notify({ level: "info", title: tx("Nothing to apply") });
      return false;
    }
    const { relPath, path = relPath, kind } = files[0]!;
    const ok = await confirm({
      title: "Accept Changes",
      message: (
        <>
          <p>
            {files.length === 1
              ? tx`Copy the changes to ${basename(path)} into the local checkout?`
              : tx`Copy the changes to ${files.length} files into the local checkout?`}
          </p>
          <p>{tx("They land uncommitted. Files you changed yourself since the task started are left alone.")}</p>
        </>
      ),
      ok: "Accept",
      icon: "warning",
    });
    if (!ok) return false;
    // A deleted or a binary file has no text to show; of any other, the diff couldn't be read.
    const none = text === null && (kind === "deleted" || (await call(commands.fsProbe(path))).binary);
    const shown = text === undefined || none || kind === "deleted" ? null : { path, text: text ?? "" };
    const outcome = await acceptChanges(task.id, files, shown);
    if (text === undefined || outcome.skipped.length) notifications().notify(acceptNotice(outcome));
    return !outcome.skipped.length;
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx("Cannot accept the changes"),
      body: e instanceof Error ? e.message : String(e),
    });
    void refreshChanges(task.id);
    return false;
  }
}

/**
 * Diff of `change` in the grouped view: `HEAD` ↔ the working file. For one of `fromStart` the left
 * side is how the task found the file, which is also what rolling it back restores.
 */
function uncommittedDiffData(task: DiffTask, change: AgentChange, fromStart: readonly string[]): DiffData {
  const oldPath = change.oldPath ? repositoryPath(task.cwd, change.oldPath) : undefined;
  const left: DiffData["left"] =
    change.kind === "added" || change.kind === "untracked"
      ? { type: "text", text: "", label: "(does not exist)", absent: true }
      : fromStart.includes(change.relPath)
        ? { type: "agentBase", task: task.id, view: "group", label: tx("Before Task") }
        : { type: "rev", rev: "HEAD", path: oldPath, label: "HEAD" };
  const right: DiffData["right"] =
    change.kind === "deleted"
      ? { type: "text", text: "", label: "(deleted)", absent: true }
      : {
          type: "worktree",
          label:
            isWorktreeSession(task, useProject.getState().project?.root ?? null) && task.branch
              ? branchLabel(task.branch)
              : "Working tree",
        };
  return {
    path: change.path,
    left,
    right,
    context: agentChangeReviewContextData(task.id, { baseScope: "head", deleted: change.kind === "deleted" }),
  };
}

/** Registration needed before a diff reads revisions inside the task's own or nested worktree. */
async function ensureTaskRepo(task: DiffTask, extraRepos?: readonly (string | null | undefined)[]) {
  // A worktree is its own repository, outside the project's: `vcs_file_at` reads it only once
  // it is registered as an external log for this window.
  const windowRoot = useProject.getState().project?.root ?? null;
  const targets = new Set<string>();
  if (isWorktreeSession(task, windowRoot)) targets.add(task.cwd);
  const baseRoot = task.projectRoot ?? windowRoot ?? task.cwd;
  for (const repo of extraRepos ?? []) {
    if (repo && !sameFolder(repo, baseRoot)) targets.add(repo);
  }
  await Promise.all([...targets].map((repo) => call(commands.vcsOpenExternalLog(repo)).catch(() => undefined)));
}

/** Diff of a file of one of the task's commits: `parent ↔ commit`. */
function commitFileDiff(task: DiffTask, commit: AgentCommit, file: AgentChange): DiffData {
  return {
    ...commitFileDiffData(
      {
        id: commit.id,
        shortId: commit.shortId,
        parents: commit.parent ? [commit.parent] : [],
        repo: task.cwd,
      },
      { path: file.relPath, kind: file.kind, oldPath: file.oldPath },
    ),
    context: agentChangeReviewContextData(task.id, { commit: commit.id, deleted: file.kind === "deleted" }),
  };
}

interface MatrixRow {
  relPath: string;
  byAttempt: Array<AgentChange | undefined>;
  diverges: boolean;
}

/** Direct worktree-to-worktree file diff (`Attempt A ↔ Attempt B`). */
function crossWorktreeFileDiff(
  leftTask: AgentTask,
  leftLabel: string,
  leftChange: AgentChange | undefined,
  rightTask: AgentTask,
  rightLabel: string,
  rightChange: AgentChange | undefined,
  relPath: string,
): DiffData {
  const leftAddedOnlyInRight = !leftChange && (rightChange?.kind === "added" || rightChange?.kind === "untracked");
  const rightAddedOnlyInLeft = !rightChange && (leftChange?.kind === "added" || leftChange?.kind === "untracked");
  const leftAbsent = leftChange?.kind === "deleted" || leftAddedOnlyInRight;
  const rightAbsent = rightChange?.kind === "deleted" || rightAddedOnlyInLeft;
  const leftPath = leftChange?.path ?? repositoryPath(leftTask.cwd, relPath);
  const rightPath = rightChange?.path ?? repositoryPath(rightTask.cwd, relPath);
  return {
    path: rightPath,
    left: leftAbsent
      ? { type: "text", text: "", label: leftLabel, absent: true }
      : { type: "file", path: leftPath, label: leftLabel },
    right: rightAbsent
      ? { type: "text", text: "", label: rightLabel, absent: true }
      : { type: "file", path: rightPath, label: rightLabel },
    title: `${basename(relPath)} (${leftLabel} ↔ ${rightLabel})`,
  };
}

export function ComparisonChangesView({
  batchId,
  attempts,
  focusTaskId,
  acceptedTaskId,
  onAcceptOrSwap,
  onUnaccept,
}: {
  batchId: string;
  attempts: readonly AgentTask[];
  focusTaskId?: string | null;
  acceptedTaskId?: string | null;
  onAcceptOrSwap: (task: AgentTask) => void;
  onUnaccept: (task: AgentTask) => void;
}) {
  const changesMap = useAgents((s) => s.changes);
  const [mode, setMode] = useState<"base" | "pairwise">("base");
  const [selectedTaskId, setSelectedTaskId] = useState<string>(() => focusTaskId ?? attempts[0]?.id ?? "");
  const [leftId, setLeftId] = useState<string>(() => attempts[0]?.id ?? "");
  const [rightId, setRightId] = useState<string>(() => attempts[1]?.id ?? attempts[0]?.id ?? "");
  const [selectedRelPath, setSelectedRelPath] = useState<string | null>(null);
  const diffRef = useRef<CombinedDiffHandle>(null);

  useEffect(() => {
    if (focusTaskId && attempts.some((a) => a.id === focusTaskId)) {
      setSelectedTaskId(focusTaskId);
    }
  }, [focusTaskId, attempts]);

  const attemptIdsKey = attempts.map((a) => a.id).join(",");
  useEffect(() => {
    for (const a of attempts) {
      void refreshSinceStartChanges(a.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attemptIdsKey]);

  const activeAttempt = attempts.find((a) => a.id === selectedTaskId) ?? attempts[0] ?? null;
  const leftAttempt = attempts.find((a) => a.id === leftId) ?? attempts[0] ?? null;
  const rightAttempt =
    attempts.find((a) => a.id === rightId) ?? attempts.find((a) => a.id !== leftAttempt?.id) ?? attempts[0] ?? null;

  const matrixRows = useMemo<MatrixRow[]>(() => {
    const allPaths = new Set<string>();
    const perAttempt = attempts.map((a) => {
      const list = changesMap.get(a.id) ?? [];
      for (const c of list) allPaths.add(c.relPath);
      return new Map(list.map((c) => [c.relPath, c]));
    });
    return [...allPaths].sort().map((relPath) => {
      const byAttempt = perAttempt.map((m) => m.get(relPath));
      const signatures = new Set(byAttempt.map((c) => (c ? `${c.kind}:${c.added}:${c.removed}` : "none")));
      return { relPath, byAttempt, diverges: signatures.size > 1 };
    });
  }, [attempts, changesMap]);

  const [diffItems, setDiffItems] = useState<CombinedDiffItem[]>([]);
  useEffect(() => {
    let live = true;
    const run = async () => {
      if (mode === "pairwise" && leftAttempt && rightAttempt) {
        const leftIdx = attempts.indexOf(leftAttempt);
        const rightIdx = attempts.indexOf(rightAttempt);
        const leftLabel = `#${leftIdx + 1} ${attemptDisplayLabel(leftAttempt)}`;
        const rightLabel = `#${rightIdx + 1} ${attemptDisplayLabel(rightAttempt)}`;
        const leftMap = new Map((changesMap.get(leftAttempt.id) ?? []).map((c) => [c.relPath, c]));
        const rightMap = new Map((changesMap.get(rightAttempt.id) ?? []).map((c) => [c.relPath, c]));
        const union = [...new Set([...leftMap.keys(), ...rightMap.keys()])].sort();
        const built: CombinedDiffItem[] = union.map((relPath) => ({
          key: relPath,
          detail: relPath.includes("/") ? dirname(relPath) : "",
          data: crossWorktreeFileDiff(
            leftAttempt,
            leftLabel,
            leftMap.get(relPath),
            rightAttempt,
            rightLabel,
            rightMap.get(relPath),
            relPath,
          ),
        }));
        if (live) setDiffItems(built);
        return;
      }
      if (!activeAttempt) {
        if (live) setDiffItems([]);
        return;
      }
      const list = changesMap.get(activeAttempt.id) ?? [];
      const built = await Promise.all(
        list.map(async (c) => ({
          key: c.relPath,
          detail: c.relPath.includes("/") ? dirname(c.relPath) : "",
          data: await changeDiffData(activeAttempt, c.path, "task", c.kind),
        })),
      );
      if (live) setDiffItems(built);
    };
    void run();
    return () => {
      live = false;
    };
  }, [mode, activeAttempt, leftAttempt, rightAttempt, attempts, changesMap]);

  const activeAttemptComments = useAgentDiffComments((s) =>
    activeAttempt ? (s.comments.get(activeAttempt.id) ?? NO_COMMENTS) : NO_COMMENTS,
  );
  const activeAttemptCommentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of activeAttemptComments) {
      if (matchesDiffScope(c, c.path, null, "sinceStart")) counts.set(c.path, (counts.get(c.path) ?? 0) + 1);
    }
    return counts;
  }, [activeAttemptComments]);
  const attemptOptions = attempts.map((a, idx) => ({
    value: a.id,
    label: `#${idx + 1} · ${attemptDisplayLabel(a)}`,
    verbatim: true,
  }));

  const canPairwise = attempts.filter((a) => a.isolation === "worktree").length >= 2;
  const targetForAccept = mode === "pairwise" ? rightAttempt : activeAttempt;
  const targetChangesCount = targetForAccept ? (changesMap.get(targetForAccept.id)?.length ?? 0) : 0;

  const matrixRowTarget = (row: MatrixRow): { path: string; deleted: boolean } => {
    const preferred = targetForAccept ? attempts.indexOf(targetForAccept) : -1;
    const change = (preferred >= 0 ? row.byAttempt[preferred] : undefined) ?? row.byAttempt.find(Boolean);
    if (change) return { path: change.path, deleted: change.kind === "deleted" };
    return {
      path: targetForAccept ? repositoryPath(targetForAccept.cwd, row.relPath) : row.relPath,
      deleted: false,
    };
  };

  const matrixRowFile = (row: MatrixRow) => {
    const { path, deleted } = matrixRowTarget(row);
    return deleted ? null : path;
  };

  const matrixRef = useRef<HTMLDivElement>(null);
  useDiffSource(matrixRef, {
    diff: () => {
      if (!selectedRelPath) return null;
      const itemIndex = diffItems.findIndex((d) => d.key === selectedRelPath);
      if (itemIndex < 0) return null;
      return withChain(
        diffItems.map((d) => d.data),
        itemIndex,
      );
    },
  });

  const matrixTree = (
    <div
      ref={matrixRef}
      className={compareStyles.matrixScroller}
      onKeyDown={(e) => {
        if (e.defaultPrevented || !selectedRelPath) return;
        const row = matrixRows.find((r) => r.relPath === selectedRelPath);
        if (!row) return;
        const stroke = strokeOf(e.nativeEvent);
        const copy = stroke && normalizeBinding(macStroke(stroke));
        if (copy === "Meta+C" || copy === "Shift+Meta+C") {
          e.preventDefault();
          e.stopPropagation();
          copyPaths([matrixRowTarget(row).path], copy === "Meta+C" ? "name" : "absolute");
          return;
        }
        const jumpKey = e.key === "F4" || (isMacHost() && e.metaKey && e.key === "ArrowDown");
        if (jumpKey && !e.altKey && !e.shiftKey && !e.ctrlKey) {
          const target = matrixRowTarget(row);
          if (!target.deleted) {
            e.preventDefault();
            e.stopPropagation();
            void editorService().openFile(target.path, { focus: true });
          }
        }
      }}
    >
      {matrixRows.length === 0 ? (
        <EmptyState title="No changes" />
      ) : (
        matrixRows.map((row) => (
          <button
            key={row.relPath}
            type="button"
            className={`${compareStyles.matrixRow}${selectedRelPath === row.relPath ? ` ${compareStyles.matrixRowSelected}` : ""}`}
            onClick={() => {
              setSelectedRelPath(row.relPath);
              diffRef.current?.reveal(row.relPath);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setSelectedRelPath(row.relPath);
              const { path: absPath, deleted: isDeleted } = matrixRowTarget(row);
              const itemIndex = diffItems.findIndex((d) => d.key === row.relPath);
              const menuItems: MenuItem[] = [];
              if (itemIndex >= 0) {
                menuItems.push({
                  id: "show-diff",
                  label: "Show Diff",
                  icon: "diff",
                  shortcut: shortcutLabel("vcs.showDiff"),
                  run: () =>
                    void openDiff(
                      withChain(
                        diffItems.map((d) => d.data),
                        itemIndex,
                      ),
                    ),
                });
              }
              menuItems.push(
                {
                  id: "jump-to-source",
                  label: "Jump to Source",
                  icon: "edit-source",
                  shortcut: "F4",
                  disabled: isDeleted,
                  run: () => void editorService().openFile(absPath, { focus: true }),
                },
                { kind: "separator" },
                {
                  id: "copy-path",
                  label: "Copy Path",
                  icon: "copy",
                  run: () => copyPaths([absPath], "absolute"),
                },
                {
                  id: "copy-name",
                  label: "Copy File Name",
                  icon: "copy",
                  run: () => copyPaths([absPath], "name"),
                },
              );
              showContextMenu(e, menuItems);
            }}
          >
            <span className={compareStyles.matrixFileTop}>
              <ChangedFileIcon path={matrixRowFile(row)} name={basename(row.relPath)} size={14} />
              <span className={compareStyles.matrixFileName} title={row.relPath}>
                {basename(row.relPath)}
              </span>
              {(() => {
                const targetPath = mode === "base" && activeAttempt ? matrixRowTarget(row).path : null;
                const count = targetPath ? (activeAttemptCommentCounts.get(targetPath) ?? 0) : 0;
                return count > 0 ? (
                  <span
                    className={styles.changeComments}
                    title={count === 1 ? tx("1 comment") : tx("{count} comments").replace("{count}", String(count))}
                  >
                    <Icon name="review-comment" size={12} />
                    {count}
                  </span>
                ) : null;
              })()}
              {row.diverges && (
                <span className={compareStyles.matrixDiffers}>
                  <T>differs</T>
                </span>
              )}
            </span>
            <span className={compareStyles.matrixBadges}>
              {row.byAttempt.map((c, idx) => (
                <span
                  key={attempts[idx]?.id ?? idx}
                  className={`${compareStyles.matrixBadge}${c ? "" : ` ${compareStyles.matrixBadgeUntouched}`}`}
                >
                  {c ? `#${idx + 1} +${c.added} -${c.removed}` : `#${idx + 1} —`}
                </span>
              ))}
            </span>
          </button>
        ))
      )}
    </div>
  );

  const compareTabKey = `agent-compare-changes:${batchId}:${mode}:${activeAttempt?.id ?? ""}:${leftAttempt?.id ?? ""}:${rightAttempt?.id ?? ""}`;

  return (
    <section className={styles.changes} aria-label={tx("Changes")}>
      <CombinedDiffView
        key={compareTabKey}
        handle={diffRef}
        items={diffItems}
        tabKey={compareTabKey}
        toolbarStart={
          <>
            {canPairwise && (
              <Select
                variant="ghost"
                aria-label="Diff comparison mode"
                value={mode}
                options={[
                  { value: "base", label: tx("Attempt vs Base") },
                  { value: "pairwise", label: tx("Attempt A vs Attempt B") },
                ]}
                onChange={(v) => setMode(v as "base" | "pairwise")}
              />
            )}
            {mode === "pairwise" && canPairwise ? (
              <>
                <Select
                  variant="framed"
                  aria-label="Left attempt"
                  value={leftAttempt?.id ?? null}
                  options={attemptOptions}
                  onChange={setLeftId}
                />
                <span className={compareStyles.pairwiseArrow}>↔</span>
                <Select
                  variant="framed"
                  aria-label="Right attempt"
                  value={rightAttempt?.id ?? null}
                  options={attemptOptions}
                  onChange={setRightId}
                />
              </>
            ) : (
              <Select
                variant="framed"
                aria-label="Attempt"
                value={activeAttempt?.id ?? null}
                options={attemptOptions}
                onChange={setSelectedTaskId}
              />
            )}
          </>
        }
        toolbarEnd={
          <>
            {mode === "base" && activeAttempt && <AgentDiffReviewActions taskId={activeAttempt.id} />}
            {targetForAccept && targetForAccept.isolation === "worktree" && (
              <>
                {targetForAccept.applied ? (
                  <Button
                    variant="secondary"
                    size="small"
                    icon="diff-revert"
                    disabled={isBusy(targetForAccept.status)}
                    onClick={() => onUnaccept(targetForAccept)}
                  >
                    Undo Accept
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="small"
                    icon="check"
                    disabled={targetChangesCount === 0 || isBusy(targetForAccept.status)}
                    onClick={() => onAcceptOrSwap(targetForAccept)}
                  >
                    {acceptedTaskId && acceptedTaskId !== targetForAccept.id ? "Swap to Attempt" : "Accept Attempt"}
                  </Button>
                )}
              </>
            )}
            <IconButton
              size="small"
              icon="refresh"
              title="Refresh"
              onClick={() => attempts.forEach((a) => void refreshSinceStartChanges(a.id))}
            />
          </>
        }
        files={{
          content: matrixTree,
          label: tx("Resize changed files"),
          storageKey: "openidea.agents.compareChanges.files",
        }}
      />
    </section>
  );
}
