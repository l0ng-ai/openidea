/**
 * Compact session header at the top of a conversation: agent identity, workspace/branch/worktree,
 * PR & Resources popovers, and terminal shortcut. Keeps environment metadata out of the composer.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEntry, AgentTask, Branch } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { formatMessage, useTx } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import { Icon, IconButton, showContextMenu, T } from "@/ui";
import { editorService, notifications } from "@/workbench/contributions";
import clsx from "clsx";
import { AgentBranchPicker } from "../AgentBranchPicker";
import { attemptDisplayLabel, collectBatchTasks } from "../compareModel";
import { summarizeEntriesUsage } from "../observabilityModel";
import styles from "../Session.module.css";
import { LiveSessionAssets } from "../SessionAssets";
import { formatSentAt } from "../conversation";
import { branchLabel, hasTaskTerminal, isBusy, sessionKey, statusLabel } from "../model";
import { agentIcon, openComparison, openTask, useAgents } from "../store";
import { taskMenu } from "../taskActions";
import { useChatWidth } from "../chatWidth";
import { ChatWidthActions } from "./ChatWidthActions";
import { isExternalWorktreeTask, isWorktreeSession } from "../worktreePath";

export function SessionHeader({
  task,
  entries,
  entriesRevision,
  head,
  onFocusComposer,
}: {
  task: AgentTask;
  entries: readonly AgentEntry[] | null;
  /** Bumped when `entries` was grown in place. */
  entriesRevision?: number;
  head: string | null;
  onFocusComposer: () => void;
}) {
  const usageSummary = useMemo(() => summarizeEntriesUsage(entries), [entries]);
  const tx = useTx();
  const chatWidth = useChatWidth(task);
  const icon = useAgents((s) => agentIcon(task.provider, s.providers));
  const agentName = useAgents((s) => s.providers.find((p) => p.id === task.provider)?.name ?? task.provider);
  const project = useProject((s) => s.project);
  const projectRoot = task.projectRoot ?? project?.root ?? null;
  const projectName = project?.workspace && projectRoot ? basename(projectRoot) : project?.name;
  const externalWorktree = isExternalWorktreeTask(task, projectRoot);
  const local = !isWorktreeSession(task, projectRoot);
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

  const tasksMap = useAgents((s) => s.tasks);
  const batchGroup = useMemo(
    () => (task.batch ? collectBatchTasks(tasksMap.values(), task.batch.id) : null),
    [task.batch, tasksMap],
  );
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
        {branch &&
          (externalWorktree ? (
            <span
              className={styles.fact}
              title={tx`Worktree branch: ${branch}`}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                showContextMenu(e, [
                  {
                    id: "copy-branch",
                    label: "Copy Branch Name",
                    icon: "copy",
                    run: () => void navigator.clipboard?.writeText(branch),
                  },
                ]);
              }}
            >
              <Icon name="branch" size={13} />
              <span className={styles.factText}>{branch}</span>
            </span>
          ) : (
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
          ))}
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
        <ChatWidthActions target={task.id} width={chatWidth} />
        {task.swarm?.member === "coordinator" && (
          <IconButton
            size="small"
            icon="swarm"
            title="Open Swarm"
            onClick={() => void executeAction("agents.openSwarm", task.swarm?.swarmId)}
          />
        )}
        {task.batch && batchGroup && (batchGroup.attempts.length > 1 || batchGroup.judge) && (
          <>
            <button
              type="button"
              className={styles.statusChip}
              title={tx("Open Model Comparison")}
              onClick={() => openComparison(task.batch!.id)}
            >
              <Icon name="scale" size={12} />
              <span>{tx`Compare (${batchGroup.attempts.length})`}</span>
            </button>
            {batchGroup.attempts.map((sibling, idx) => (
              <button
                key={sibling.id}
                type="button"
                className={styles.statusChip}
                aria-current={sibling.id === task.id ? "true" : undefined}
                title={attemptDisplayLabel(sibling, idx)}
                onClick={(e) => {
                  if (sibling.id === task.id) return;
                  if (e.altKey || e.metaKey || e.ctrlKey) {
                    void editorService().openInput(
                      {
                        kind: "agent-session",
                        key: sessionKey(sibling.id),
                        data: { task: sibling.id, title: sibling.title },
                      },
                      { side: true, focus: true },
                    );
                  } else {
                    openTask(sibling.id);
                  }
                }}
              >
                <span>{`#${idx + 1}`}</span>
              </button>
            ))}
          </>
        )}
        <LiveSessionAssets
          task={task}
          entries={entries}
          entriesRevision={entriesRevision}
          head={head}
          placement="bottom-end"
          onFocusComposer={onFocusComposer}
        />
        <IconButton
          size="small"
          icon="toolwindow-profiler"
          title={`${tx("Session Usage")} · ${formatMessage(tx("{count} calls"), { count: usageSummary.totalCalls })}\n${formatMessage(tx("MCP {mcp} · Skills {skills} · Memory {mem}"), { mcp: usageSummary.mcpCalls, skills: usageSummary.skillUses, mem: usageSummary.memoryOps })}`}
          aria-label="Show Agent Session Usage"
          data-testid="session-usage-toggle"
          action="agents.showUsage"
          actionArg={task.id}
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
