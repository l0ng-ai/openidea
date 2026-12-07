import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentChange, AgentCommit, AgentTask, Branch } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import clsx from "clsx";
import { Icon, IconButton, showContextMenu, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { AgentBranchPicker } from "../AgentBranchPicker";
import styles from "../Session.module.css";
import { formatSentAt } from "../conversation";
import { branchLabel, hasTaskTerminal, isBusy, statusLabel } from "../model";
import { agentIcon, useAgents } from "../store";
import { taskMenu } from "../taskActions";

/** The task's terminal, at the end of its status line. */
function StatusActions({ task }: { task: AgentTask }) {
  return (
    <span className={styles.statusActions}>
      <IconButton
        size="small"
        icon="terminal"
        title="Terminal"
        onClick={() => void executeAction("terminal.openAt", task.cwd)}
      />
    </span>
  );
}

/**
 * The task's agent, model, checkout and state, just above the composer. In a narrow session it fits
 * the width as the agent panels of Zed and Cursor do: the provider shows its icon alone and the
 * changes their count, then what the IDE shows elsewhere (the project's branch, the task's state)
 * gives way, keeping the changes and the meters; tooltips keep the full text.
 */
export function SessionStatus({
  task,
  head,
  changes,
  commits,
  effortAnnouncement,
  onOpenChanges,
}: {
  task: AgentTask;
  head: string | null;
  changes: AgentChange[] | null;
  commits: readonly AgentCommit[];
  effortAnnouncement: string | null;
  onOpenChanges: () => void;
}) {
  const tx = useTx();
  const icon = useAgents((s) => agentIcon(task.provider, s.providers));
  const agentName = useAgents((s) => s.providers.find((p) => p.id === task.provider)?.name ?? task.provider);
  const project = useProject((s) => s.project);
  const projectRoot = task.projectRoot ?? project?.root ?? null;
  const projectName = project?.workspace && projectRoot ? basename(projectRoot) : project?.name;
  const local = task.isolation !== "worktree";
  const busy = isBusy(task.status);
  const rawBranch = local ? head : branchLabel(task.branch) || null;
  const [checkedOut, setCheckedOut] = useState<{ taskId: string; raw: string | null; branch: string } | null>(null);
  const branch =
    checkedOut && checkedOut.taskId === task.id && checkedOut.raw === rawBranch ? checkedOut.branch : rawBranch;
  const [branchesState, setBranchesState] = useState<{ repo: string | null; list: Branch[] }>({
    repo: project?.workspace ? projectRoot : null,
    list: [],
  });
  const loadBranchesSeq = useRef(0);
  const currentRepo = project?.workspace ? projectRoot : null;
  useEffect(() => {
    loadBranchesSeq.current += 1;
  }, [currentRepo]);
  const branches = branchesState.repo === currentRepo ? branchesState.list : [];
  const loadBranches = useCallback(() => {
    if (typeof commands.vcsBranches !== "function") return;
    const seq = ++loadBranchesSeq.current;
    const repo = currentRepo;
    void call(commands.vcsBranches(repo))
      .then((list) => {
        if (loadBranchesSeq.current === seq) setBranchesState({ repo, list });
      })
      .catch(() => undefined);
  }, [currentRepo]);
  const pickedModel = task.status !== "archived" && task.config.some((o) => o.category === "model");
  const added = changes?.reduce((n, c) => n + c.added, 0) ?? 0;
  const removed = changes?.reduce((n, c) => n + c.removed, 0) ?? 0;
  const filesLabel = changes?.length
    ? tx(changes.length === 1 ? "1 changed file" : "{count} changed files").replace("{count}", String(changes.length))
    : "";
  const commitsLabel = tx(commits.length === 1 ? "1 commit" : "{count} commits").replace(
    "{count}",
    String(commits.length),
  );
  return (
    <div
      className={styles.statusBar}
      onContextMenu={(e) => {
        e.preventDefault();
        showContextMenu(e, taskMenu([task]));
      }}
    >
      {/* Where the task works, in one quiet line like the new-task page: project (in a workspace), branch, worktree. */}
      <span className={styles.where} title={task.cwd}>
        {/* Which agent runs the task: with several tasks side by side, this tells their answers apart. */}
        <span className={styles.fact} title={agentName}>
          <Icon name={icon} size={13} />
          <span className={clsx(styles.factText, styles.providerName)}>{agentName}</span>
        </span>
        {project?.workspace && projectName && (
          <span className={styles.fact}>
            <Icon name="folder" size={13} />
            <span className={styles.factText}>{projectName}</span>
          </span>
        )}
        {branch && (
          // A local task's branch is the project's; both local and worktree sessions can switch branches when idle.
          <span className={clsx(styles.fact, local && styles.shownElsewhere)}>
            <AgentBranchPicker
              mode="checkout"
              branches={branches}
              value={branch}
              repo={local ? (project?.workspace ? projectRoot : null) : null}
              taskId={local ? undefined : task.id}
              disabled={busy || task.status === "archived"}
              title={
                busy
                  ? tx("Stop the current turn to switch branches")
                  : local
                    ? tx`Branch: ${branch}`
                    : tx`Worktree branch: ${branch}`
              }
              onOpen={loadBranches}
              onCheckedOut={(next) => setCheckedOut({ taskId: task.id, raw: rawBranch, branch: next })}
            />
          </span>
        )}
        {!local && (
          <button
            type="button"
            className={styles.statusChip}
            title={tx`Worktree: ${task.cwd} (click to copy path)`}
            onClick={() => {
              void navigator.clipboard?.writeText(task.cwd);
              notifications().notify({ level: "info", title: tx("Copied worktree path"), body: task.cwd });
            }}
          >
            <T>Worktree</T>
          </button>
        )}
        {task.model && !pickedModel && <span className={styles.fact}>{task.model}</span>}
        {!!task.stats?.compressions && (
          <span className={styles.fact} title={tx("The agent compressed the conversation to fit its context")}>
            {tx("compressed ×{count}").replace("{count}", String(task.stats.compressions))}
          </span>
        )}
      </span>
      {/* Ready is the usual state: only the others are worth a word. */}
      {task.status !== "ready" && (
        // The composer shows a running or waiting task; a usage limit says when it resets, nowhere else.
        <span className={clsx(styles.state, task.status !== "limited" && styles.shownElsewhere)}>
          <T>{statusLabel(task.status)}</T>
          {task.status === "limited" && task.resetsMs != null && ` · ${tx`resets ${formatSentAt(task.resetsMs)}`}`}
        </span>
      )}
      <span className={styles.state} role="status" aria-live="polite" aria-atomic="true">
        {effortAnnouncement ? tx("Effort: {level}").replace("{level}", effortAnnouncement) : ""}
      </span>
      {/* What changed sits before the meter, time and terminal, or above them when the row is full. */}
      <span className={styles.statusEnd}>
        {(!!changes?.length || !!commits.length) && (
          <span className={styles.statusChips}>
            {!!changes?.length && (
              <button type="button" className={styles.statusChip} title={filesLabel} onClick={onOpenChanges}>
                <Icon name="edit" size={12} />
                {/* The counts are the chip's own items, so its gap spaces them and the label can still truncate. */}
                <span className={styles.statusChipLabel}>{filesLabel}</span>
                <span className={styles.statusChipCount} aria-hidden>
                  {changes.length}
                </span>
                {added > 0 && <span className={styles.added}>+{added}</span>}
                {removed > 0 && <span className={styles.removed}>−{removed}</span>}
              </button>
            )}
            {!!commits.length && (
              <button type="button" className={styles.statusChip} title={commitsLabel} onClick={onOpenChanges}>
                <Icon name="commit" size={12} />
                <span className={styles.statusChipLabel}>{commitsLabel}</span>
                <span className={styles.statusChipCount} aria-hidden>
                  {commits.length}
                </span>
              </button>
            )}
          </span>
        )}
        {hasTaskTerminal(task, projectRoot) && (
          <span className={styles.statusMeters}>
            <StatusActions task={task} />
          </span>
        )}
      </span>
    </div>
  );
}
