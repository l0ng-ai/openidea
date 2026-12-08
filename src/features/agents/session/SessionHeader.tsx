/**
 * Compact session header at the top of a conversation: agent identity, workspace/branch/worktree,
 * PR & Resources popovers, and terminal shortcut. Keeps environment metadata out of the composer.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentEntry, AgentTask, Branch } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import { Icon, IconButton, showContextMenu, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import clsx from "clsx";
import { AgentBranchPicker } from "../AgentBranchPicker";
import styles from "../Session.module.css";
import { SessionAssets } from "../SessionAssets";
import { formatSentAt } from "../conversation";
import { branchLabel, hasTaskTerminal, isBusy, statusLabel } from "../model";
import { agentIcon, useAgents } from "../store";
import { taskMenu } from "../taskActions";

export function SessionHeader({
  task,
  entries,
  entriesRevision,
  head,
  onFocusComposer,
  swarmShown,
  onToggleSwarm,
}: {
  task: AgentTask;
  entries: readonly AgentEntry[] | null;
  /** Bumped when `entries` was grown in place. */
  entriesRevision: number;
  head: string | null;
  onFocusComposer: () => void;
  /** The task coordinates a swarm: whether its pane is shown. */
  swarmShown?: boolean;
  onToggleSwarm?: () => void;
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
  return (
    <div
      className={styles.sessionHeader}
      data-testid="session-header"
      onContextMenu={(e) => {
        e.preventDefault();
        showContextMenu(e, taskMenu([task]));
      }}
    >
      <div className={styles.sessionHeaderLeft} title={task.cwd}>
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
        {task.status === "limited" && (
          <span className={styles.state}>
            <T>{statusLabel(task.status)}</T>
            {task.resetsMs != null && ` · ${tx`resets ${formatSentAt(task.resetsMs)}`}`}
          </span>
        )}
      </div>

      <div className={styles.sessionHeaderRight}>
        {onToggleSwarm && (
          <IconButton
            size="small"
            icon="swarm"
            title={swarmShown ? "Hide Swarm" : "Show Swarm"}
            pressed={swarmShown}
            onClick={onToggleSwarm}
          />
        )}
        <SessionAssets
          task={task}
          entries={entries}
          entriesRevision={entriesRevision}
          head={head}
          placement="bottom-end"
          onFocusComposer={onFocusComposer}
        />
        {hasTaskTerminal(task, projectRoot) && (
          <IconButton
            size="small"
            icon="terminal"
            title="Terminal"
            onClick={() => void executeAction("terminal.openAt", task.cwd)}
          />
        )}
      </div>
    </div>
  );
}
