/**
 * Parallel Model Comparison editor tab (`agent-compare`): side-by-side live session tiles,
 * optional AI Judge scorecard, cross-worktree file-agreement matrix & pairwise diffs,
 * broadcast/scoped follow-ups, reversible Accept / Swap / Undo, and unchosen-attempt cleanup.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type { AgentConfigOption, AgentEntry, AgentTask } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import {
  Badge,
  Button,
  Chip,
  EmptyState,
  Icon,
  IconButton,
  Select,
  Spinner,
  T,
  Tabs,
  showContextMenu,
  type SelectOption,
  type TabItem,
} from "@/ui";
import { editorService, notifications, usePaneShown, type EditorInput } from "@/workbench/contributions";
import { confirm, confirmChecked } from "@/workbench/messages";
import { useAgentSettings } from "@/platform/agentSettings";
import {
  attemptDisplayLabel,
  collectBatchTasks,
  formatDurationShort,
  formatTokensShort,
  parseJudgeScorecard,
  summarizeBatchCounts,
  taskActiveDurationMs,
  type JudgeCheckState,
} from "./compareModel";
import { Composer } from "./Composer";
import { canSend, emptyDraft } from "./composerModel";
import { AgentFontZoomIndicator } from "./AgentFontZoomIndicator";
import { useAgentFontZoomSurface } from "./fontZoom";
import { branchLabel, compareKey, isBusy, isInterrupted, sessionKey } from "./model";
import { ComparisonChangesView, useChangesRefresh } from "./session/ChangesTab";
import { QuestionCard, type QuestionAnswer } from "./session/QuestionForm";
import { Stream } from "./session/Stream";
import { SubmitButton } from "./SubmitButton";
import {
  NO_COMMANDS,
  acceptChanges,
  agentIcon,
  cancelTask,
  deleteTask,
  draftConfig,
  judgeComparisonBatch,
  loadEntries,
  openTask,
  refreshModelsForProvider,
  refreshSinceStartChanges,
  sendComparisonPrompt,
  swapAcceptedChanges,
  unacceptChanges,
  useAgents,
  useVisibleProviders,
} from "./store";
import { taskMenu } from "./taskActions";
import styles from "./ParallelComparison.module.css";

type CompareMode = "grid" | "scorecard" | "changes";
const NO_CONFIG: readonly AgentConfigOption[] = [];

function tokenTotalOf(task: AgentTask | null | undefined): number {
  const t = task?.stats?.tokens;
  return t ? t.input + t.output : 0;
}

export function ParallelComparisonEditor({ input }: { input: EditorInput }) {
  const data = input.data as { batchId: string; title?: string };
  return <ParallelComparisonBody key={data.batchId} batchId={data.batchId} fallbackTitle={data.title} />;
}

function AttemptStatusBadge({ task }: { task: AgentTask }) {
  const tx = useTx();
  if (task.status === "needsInput") {
    return (
      <Badge dot tone="warning">
        {tx("Needs input")}
      </Badge>
    );
  }
  if (isBusy(task.status)) {
    return <Spinner size={12} label={tx("Running")} />;
  }
  if (task.status === "failed" || task.status === "limited") {
    return (
      <Badge dot tone="danger">
        {tx("Failed")}
      </Badge>
    );
  }
  if (isInterrupted(task)) {
    return (
      <Badge dot tone="warning">
        {tx("Interrupted")}
      </Badge>
    );
  }
  return null;
}

function AttemptTile({
  task,
  index,
  recommended,
  acceptedTask,
  fontZoom,
  onInspectChanges,
  onAcceptOrSwap,
  onUnaccept,
}: {
  task: AgentTask;
  index: number;
  recommended: boolean;
  acceptedTask: AgentTask | null;
  fontZoom: number;
  onInspectChanges: (taskId: string) => void;
  onAcceptOrSwap: (task: AgentTask) => void;
  onUnaccept: (task: AgentTask) => void;
}) {
  const tx = useTx();
  const providers = useAgents((s) => s.providers);
  const connected = useAgents((s) => s.loaded);
  const entries = useAgents((s) => s.entries.get(task.id)) ?? null;
  const revision = useAgents((s) => s.entryRevisions.get(task.id) ?? 0);
  const loadError = useAgents((s) => s.entryLoads.get(task.id)?.error);
  const changes = useAgents((s) => s.changes.get(task.id)) ?? null;
  useChangesRefresh(task.id);
  const drafts = useRef(new Map<string, QuestionAnswer[]>());
  const tileRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!connected) return;
    if (!useAgents.getState().entries.has(task.id)) {
      void loadEntries(task.id).catch(() => undefined);
    }
  }, [connected, task.id]);

  const label = attemptDisplayLabel(task, index);
  const busy = isBusy(task.status);
  const durationMs = taskActiveDurationMs(entries);
  const tokens = tokenTotalOf(task);
  const added = (changes ?? []).reduce((sum, c) => sum + c.added, 0);
  const removed = (changes ?? []).reduce((sum, c) => sum + c.removed, 0);
  const changeCount = changes?.length ?? 0;
  const branch = task.isolation === "worktree" && task.branch ? branchLabel(task.branch) : null;
  const tileTooltip = [
    `#${index + 1} ${label}`,
    branch,
    durationMs > 0 ? formatDurationShort(durationMs) : null,
    tokens > 0 ? formatTokensShort(tokens) : null,
    task.cwd,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <section
      ref={tileRef}
      data-attempt-id={task.id}
      className={clsx(
        styles.tile,
        task.status === "needsInput" && styles.tileNeedsInput,
        task.applied && styles.tileAccepted,
      )}
      aria-label={label}
    >
      <header className={styles.tileHeader}>
        <Icon name={agentIcon(task.provider, providers)} size={14} />
        <span className={styles.tileName} title={tileTooltip}>
          {label}
        </span>
        {task.applied ? (
          <span className={clsx(styles.tag, styles.tagAccepted)}>{tx("Accepted")}</span>
        ) : (
          recommended && <span className={clsx(styles.tag, styles.tagRecommended)}>{tx("Recommended")}</span>
        )}
        <AttemptStatusBadge task={task} />
        <div className={styles.tileActions}>
          {changeCount > 0 && (
            <button
              type="button"
              className={styles.diffStatBtn}
              title={tx("View attempt changes")}
              onClick={() => onInspectChanges(task.id)}
            >
              <span className={styles.added}>{`+${added}`}</span>
              <span className={styles.removed}>{`-${removed}`}</span>
            </button>
          )}
          {task.isolation === "worktree" &&
            (task.applied ? (
              <Button
                variant="secondary"
                size="small"
                className={styles.tileActionBtn}
                disabled={busy}
                title="Undo Accept"
                onClick={() => onUnaccept(task)}
              >
                Undo
              </Button>
            ) : (
              <Button
                variant={recommended ? "primary" : "secondary"}
                size="small"
                className={styles.tileActionBtn}
                disabled={busy || changeCount === 0}
                onClick={() => onAcceptOrSwap(task)}
              >
                {acceptedTask && acceptedTask.id !== task.id ? "Swap" : "Accept"}
              </Button>
            ))}
          {busy && <IconButton size="small" icon="stop" title="Stop" onClick={() => void cancelTask(task.id)} />}
          <IconButton
            size="small"
            icon="toolwindow-agents"
            title="Open Attempt"
            onClick={(e) => {
              if (e.altKey || e.metaKey || e.ctrlKey) {
                void editorService().openInput(
                  { kind: "agent-session", key: sessionKey(task.id), data: { task: task.id, title: task.title } },
                  { side: true, focus: true },
                );
              } else {
                openTask(task.id);
              }
            }}
          />
        </div>
      </header>
      <div className={styles.tileBody}>
        <Stream
          task={task}
          entries={entries}
          revision={revision}
          loadError={loadError}
          subagent={null}
          rootCardIndex={undefined}
          onOpenSubagent={() => openTask(task.id)}
          finding={false}
          findFocus={0}
          fontZoom={fontZoom}
          onCloseFind={() => {}}
          drafts={drafts}
        />
        <QuestionCard task={task} entries={entries} drafts={drafts} />
      </div>
    </section>
  );
}

function CheckPill({ label, state }: { label: string; state: JudgeCheckState }) {
  const tx = useTx();
  return (
    <span
      className={clsx(
        styles.checkPill,
        state === "passed" && styles.checkPassed,
        state === "failed" && styles.checkFailed,
      )}
    >
      <Icon name={state === "passed" ? "check" : state === "failed" ? "close" : "minus"} size={12} />
      <span>
        {state === "passed"
          ? `${tx(label)}: ${tx("passed")}`
          : state === "failed"
            ? `${tx(label)}: ${tx("failed")}`
            : `${tx(label)}: ${tx("not run")}`}
      </span>
    </span>
  );
}

function ParallelComparisonBody({ batchId, fallbackTitle }: { batchId: string; fallbackTitle?: string }) {
  const tx = useTx();
  const shown = usePaneShown();
  const tasks = useAgents((s) => s.tasks);
  const entriesMap = useAgents((s) => s.entries);
  const changesMap = useAgents((s) => s.changes);
  const providers = useAgents((s) => s.providers);
  const catalogs = useAgents((s) => s.modelCatalogs);
  const history = useAgents((s) => s.history);
  const connected = useAgents((s) => s.loaded);
  const draft = useAgents((s) => s.draft);
  const { defaults, newTaskApprovals } = useAgentSettings();
  const project = useProject((s) => s.project);

  const {
    attempts,
    judge,
    title: resolvedTitle,
  } = useMemo(() => collectBatchTasks(tasks.values(), batchId), [tasks, batchId]);
  const title = resolvedTitle || fallbackTitle || tx("Model Comparison");

  const [mode, setMode] = useState<CompareMode>("grid");
  const [changesFocusTaskId, setChangesFocusTaskId] = useState<string | null>(null);
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());
  const [targetIds, setTargetIds] = useState<Set<string> | null>(null);
  const [sending, setSending] = useState(false);
  const [expandedAttempt, setExpandedAttempt] = useState<number | null>(null);

  const visible = useVisibleProviders();
  const installedProviders = useMemo(
    () => visible.filter((p) => p.installed || p.source.kind !== "builtin" || p.commandOverridden),
    [visible],
  );
  const [judgeProviderId, setJudgeProviderId] = useState<string>(
    () => draft.compareJudge?.provider ?? draft.provider ?? installedProviders[0]?.id ?? "claude",
  );
  const [judgeModelVal, setJudgeModelVal] = useState<string | null>(null);
  const [startingJudge, setStartingJudge] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const composerKey = compareKey(batchId);
  const composer = useAgents((s) => s.composers.get(composerKey)) ?? emptyDraft();
  const { fontZoom, zoomStyle, customChat, indicator } = useAgentFontZoomSurface(
    rootRef,
    composerKey,
    false,
    attempts.length > 0,
  );

  // Load judge entries whenever a judge task exists.
  useEffect(() => {
    if (!connected || !judge) return;
    if (!useAgents.getState().entries.has(judge.id)) {
      void loadEntries(judge.id).catch(() => undefined);
    }
  }, [connected, judge?.id, judge]);

  // Refresh changes for attempts so diff stats appear on tiles and in the scorecard.
  const attemptIdsSig = attempts.map((a) => `${a.id}:${a.status}`).join(",");
  useEffect(() => {
    if (!connected || !shown) return;
    for (const a of attempts) {
      void refreshSinceStartChanges(a.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, shown, attemptIdsSig]);

  useEffect(() => {
    if (judgeProviderId && !catalogs.has(judgeProviderId)) {
      const found = installedProviders.find((p) => p.id === judgeProviderId);
      if (found?.installed) void refreshModelsForProvider(judgeProviderId, false);
    }
  }, [judgeProviderId, catalogs, installedProviders]);

  const judgeEntries: AgentEntry[] | null = judge ? (entriesMap.get(judge.id) ?? null) : null;
  const judgeRevision = useAgents((s) => (judge ? (s.entryRevisions.get(judge.id) ?? 0) : 0));
  const scorecard = useMemo(() => parseJudgeScorecard(judgeEntries, judgeRevision), [judgeEntries, judgeRevision]);
  const judgeDrafts = useRef(new Map<string, QuestionAnswer[]>());

  useEffect(() => {
    if (scorecard?.recommendedAttempt != null && expandedAttempt === null) {
      setExpandedAttempt(scorecard.recommendedAttempt);
    }
  }, [scorecard?.recommendedAttempt, expandedAttempt]);

  const counts = useMemo(() => summarizeBatchCounts(attempts, judge), [attempts, judge]);
  const acceptedTask = useMemo(() => attempts.find((a) => a.applied) ?? null, [attempts]);
  const visibleAttempts = useMemo(() => attempts.filter((a) => !hiddenIds.has(a.id)), [attempts, hiddenIds]);
  const effectiveTargetIds = useMemo(() => {
    const valid = new Set(attempts.map((a) => a.id));
    if (!targetIds) return valid;
    const kept = new Set([...targetIds].filter((id) => valid.has(id)));
    return kept.size > 0 ? kept : valid;
  }, [attempts, targetIds]);

  const handleAcceptOrSwap = async (target: AgentTask) => {
    const isSwap = !!acceptedTask && acceptedTask.id !== target.id;
    const targetLabel = attemptDisplayLabel(target);
    const fromLabel = acceptedTask ? attemptDisplayLabel(acceptedTask) : "";
    const ok = await confirm({
      title: isSwap ? "Swap Accepted Changes" : "Accept Changes",
      message: (
        <>
          <p>
            {isSwap
              ? tx`Revert ${fromLabel} and copy the changes from ${targetLabel} into the local checkout?`
              : tx`Copy the changes from ${targetLabel} into the local checkout?`}
          </p>
          <p>{tx("They land uncommitted. Files you changed yourself are left alone.")}</p>
        </>
      ),
      ok: isSwap ? "Swap" : "Accept",
      icon: "warning",
    });
    if (!ok) return;
    try {
      const outcome =
        isSwap && acceptedTask
          ? await swapAcceptedChanges(acceptedTask.id, target.id, null)
          : await acceptChanges(target.id, null);
      const undo = [{ label: tx("Undo Accept"), run: () => void handleUnaccept(target) }];
      if (outcome.skipped.length > 0) {
        const skippedNames = outcome.skipped.map((s) => s.path).join(", ");
        notifications().notify({
          level: "warning",
          title: tx("Changes accepted, some files kept"),
          body: tx`You changed them yourself, accept them by hand: ${skippedNames}.`,
          actions: undo,
        });
      } else {
        notifications().notify({
          level: "info",
          title: tx("Changes accepted"),
          actions: undo,
        });
      }
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Cannot accept the changes"),
        body: e instanceof Error ? e.message : String(e),
      });
    }
  };

  const handleUnaccept = async (target: AgentTask) => {
    try {
      const outcome = await unacceptChanges(target.id);
      if (outcome.skipped.length > 0) {
        const skippedNames = outcome.skipped.map((s) => s.path).join(", ");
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
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Cannot revert accepted changes"),
        body: e instanceof Error ? e.message : String(e),
      });
    }
  };

  const handleCleanUp = async () => {
    const unchosen = acceptedTask ? attempts.filter((a) => a.id !== acceptedTask.id) : attempts.slice();
    const idleUnchosen = unchosen.filter((a) => !isBusy(a.status));
    if (!idleUnchosen.length) return;
    const hasWorktree = idleUnchosen.some((a) => a.isolation === "worktree");
    const r = await confirmChecked({
      title: acceptedTask ? "Clean Up Unchosen Attempts" : "Delete Comparison Attempts",
      message: acceptedTask
        ? tx`Delete ${idleUnchosen.length} unchosen attempts and keep ${attemptDisplayLabel(acceptedTask)}?`
        : tx`Delete ${idleUnchosen.length} comparison attempts?`,
      ok: "Delete",
      icon: "warning",
      checkbox: hasWorktree ? "Also remove their worktree folders" : undefined,
      checked: hasWorktree,
    });
    if (!r) return;
    const toDelete = [...idleUnchosen, ...(!acceptedTask && judge && !isBusy(judge.status) ? [judge] : [])];
    for (const item of toDelete) {
      // oxlint-disable-next-line no-await-in-loop -- worktree cleanup mutates git metadata sequentially
      await deleteTask(item.id, item.isolation === "worktree" && r.checked).catch((e: unknown) =>
        notifications().notify({
          level: "error",
          title: tx("Cannot delete agent tasks"),
          body: e instanceof Error ? e.message : String(e),
        }),
      );
    }
    if (acceptedTask) {
      openTask(acceptedTask.id);
    }
    void editorService().closeInput?.(compareKey(batchId));
  };

  const jumpToNeedsInput = () => {
    const blocked = attempts.find((a) => a.status === "needsInput");
    if (!blocked) return;
    if (hiddenIds.has(blocked.id)) {
      setHiddenIds((prev) => {
        const next = new Set(prev);
        next.delete(blocked.id);
        return next;
      });
    }
    setMode("grid");
    requestAnimationFrame(() => {
      const el = scrollerRef.current?.querySelector<HTMLElement>(`[data-attempt-id="${blocked.id}"]`);
      el?.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
    });
  };

  const judgeProvider = installedProviders.find((p) => p.id === judgeProviderId) ?? installedProviders[0];
  const judgeConfigOpts = useMemo(() => {
    if (!judgeProvider) return [];
    const defs = defaults[judgeProvider.id] || {};
    return draftConfig(judgeProvider, { ...draft, provider: judgeProvider.id, config: {} }, defs, newTaskApprovals);
  }, [judgeProvider, defaults, draft, newTaskApprovals]);
  const judgeModelOpt = judgeConfigOpts.find((o) => o.category === "model");
  const effectiveJudgeModel = judgeModelVal ?? judgeModelOpt?.current ?? null;

  const triggerJudge = async () => {
    if (!judgeProvider || startingJudge) return;
    setStartingJudge(true);
    setMode("scorecard");
    try {
      const choices =
        judgeModelOpt && effectiveJudgeModel ? [{ id: judgeModelOpt.id, value: effectiveJudgeModel }] : [];
      await judgeComparisonBatch(batchId, {
        provider: judgeProvider.id,
        config: choices,
        mcpOverrides: {},
        skillOverrides: {},
        memoryOverrides: null,
      });
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Cannot start judge evaluation"),
        body: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setStartingJudge(false);
    }
  };

  const submitFollowUp = (now = false) => {
    if (!canSend(composer) || sending) return;
    const ids = [...effectiveTargetIds];
    if (!ids.length) return;
    setSending(true);
    sendComparisonPrompt(composerKey, ids, now)
      .catch((e: unknown) =>
        notifications().notify({
          level: "error",
          title: tx("Couldn't send the message"),
          body: e instanceof Error ? e.message : String(e),
        }),
      )
      .finally(() => setSending(false));
  };

  if (attempts.length === 0 && !judge) {
    return <EmptyState title="This comparison no longer exists" />;
  }

  const baseInfo = attempts[0]?.base ?? null;
  const rootPath = attempts[0]?.projectRoot ?? project?.root ?? "";
  const maxDurationMs = Math.max(1, ...attempts.map((a) => taskActiveDurationMs(entriesMap.get(a.id))));
  const maxTokens = Math.max(1, ...attempts.map((a) => tokenTotalOf(a)));
  // Agents that report no usage leave nothing to compare: the column goes.
  const showTokens = attempts.some((a) => tokenTotalOf(a) > 0);
  const judgeTokens = tokenTotalOf(judge);

  const providerOptions: SelectOption[] = installedProviders.map((p) => ({
    value: p.id,
    label: p.name,
    verbatim: true,
    icon: agentIcon(p.id, providers),
  }));

  const modeTabs: TabItem[] = [
    {
      id: "grid",
      label: <T>Grid</T>,
      text: "Grid",
      trailing: <span className={styles.tabBadge}>{attempts.length}</span>,
    },
    {
      id: "scorecard",
      label: <T>Scorecard</T>,
      text: "Scorecard",
      trailing: counts.judgeBusy ? (
        <Spinner size={11} />
      ) : scorecard?.recommendedAttempt != null ? (
        <span className={styles.tabBadge}>{`#${scorecard.recommendedAttempt}`}</span>
      ) : undefined,
    },
    {
      id: "changes",
      label: <T>Changes</T>,
      text: "Changes",
    },
  ];

  return (
    <div ref={rootRef} className={styles.root} style={zoomStyle} data-agent-custom-chat={customChat ? "" : undefined}>
      <div
        className={styles.header}
        data-testid="comparison-header"
        onContextMenu={(e) => {
          e.preventDefault();
          const batchMembers = judge ? [...attempts, judge] : attempts;
          showContextMenu(e, taskMenu(batchMembers, [], { comparisonBatchId: batchId }));
        }}
      >
        <div className={styles.headerTitleGroup}>
          <Icon name="scale" size={15} />
          <span className={styles.headerTitle} title={title}>
            {title}
          </span>
          {baseInfo && (
            <span className={styles.headerMeta}>
              <Icon name="branch" size={12} />
              <span>{baseInfo}</span>
            </span>
          )}
        </div>

        <Tabs
          variant="compact"
          aria-label="Comparison view"
          activeId={mode}
          onSelect={(id) => setMode(id as CompareMode)}
          items={modeTabs}
        />

        <div className={styles.headerRight}>
          {counts.needsInput > 0 && (
            <button type="button" className={styles.attentionBtn} onClick={jumpToNeedsInput}>
              <Icon name="warning" size={13} />
              <span>{tx`${counts.needsInput} needs input`}</span>
            </button>
          )}
          {counts.working > 0 && (
            <>
              <span className={styles.headerMeta}>
                <Spinner size={12} />
                <span>{tx`${counts.working} running`}</span>
              </span>
              <Button
                variant="secondary"
                size="small"
                icon="stop"
                onClick={() => {
                  for (const a of attempts) {
                    if (isBusy(a.status)) void cancelTask(a.id);
                  }
                }}
              >
                Stop All
              </Button>
            </>
          )}
          {counts.working === 0 && counts.needsInput === 0 && !judge && attempts.length >= 2 && (
            <Button variant="secondary" size="small" icon="scale" onClick={() => setMode("scorecard")}>
              Judge Results…
            </Button>
          )}
          {counts.working === 0 && counts.needsInput === 0 && attempts.length >= 1 && (
            <Button variant="secondary" size="small" onClick={() => void handleCleanUp()}>
              Clean Up…
            </Button>
          )}
        </div>
      </div>

      {mode === "grid" && (
        <div className={styles.gridArea}>
          {attempts.length > 2 && (
            <div className={styles.filterBar}>
              <span className={styles.filterLabel}>
                <T>Visible:</T>
              </span>
              <Chip selected={hiddenIds.size === 0} onClick={() => setHiddenIds(new Set())}>
                <T>All</T>
              </Chip>
              {attempts.map((a, idx) => {
                const individuallySelected = hiddenIds.size > 0 && !hiddenIds.has(a.id);
                return (
                  <Chip
                    key={a.id}
                    selected={individuallySelected}
                    onClick={() =>
                      setHiddenIds((prev) => {
                        if (prev.size === 0) {
                          return new Set(attempts.filter((item) => item.id !== a.id).map((item) => item.id));
                        }
                        const next = new Set(prev);
                        if (next.has(a.id)) {
                          next.delete(a.id);
                        } else if (next.size < attempts.length - 1) {
                          next.add(a.id);
                        } else {
                          return new Set();
                        }
                        return next;
                      })
                    }
                  >
                    {`#${idx + 1} ${attemptDisplayLabel(a)}`}
                  </Chip>
                );
              })}
            </div>
          )}

          <div ref={scrollerRef} className={styles.tilesScroller}>
            {visibleAttempts.map((a) => {
              const idx = attempts.indexOf(a);
              return (
                <AttemptTile
                  key={a.id}
                  task={a}
                  index={idx}
                  recommended={scorecard?.recommendedAttempt === idx + 1}
                  acceptedTask={acceptedTask}
                  fontZoom={fontZoom}
                  onInspectChanges={(id) => {
                    setChangesFocusTaskId(id);
                    setMode("changes");
                  }}
                  onAcceptOrSwap={(t) => void handleAcceptOrSwap(t)}
                  onUnaccept={(t) => void handleUnaccept(t)}
                />
              );
            })}
          </div>

          <div className={styles.composerDock}>
            <div className={styles.targetBar}>
              <span className={styles.filterLabel}>
                <T>Send follow-up to:</T>
              </span>
              <Chip selected={targetIds === null} onClick={() => setTargetIds(null)}>
                {tx`All (${attempts.length})`}
              </Chip>
              {attempts.map((a, idx) => {
                const scopedSelected = targetIds !== null && effectiveTargetIds.has(a.id);
                return (
                  <Chip
                    key={a.id}
                    selected={scopedSelected}
                    onClick={() => {
                      if (targetIds === null) {
                        setTargetIds(new Set([a.id]));
                        return;
                      }
                      const next = new Set(effectiveTargetIds);
                      if (next.has(a.id)) {
                        if (next.size > 1) next.delete(a.id);
                        else {
                          setTargetIds(null);
                          return;
                        }
                      } else {
                        next.add(a.id);
                      }
                      setTargetIds(next.size === attempts.length ? null : next);
                    }}
                  >
                    {`#${idx + 1} ${attemptDisplayLabel(a)}`}
                  </Chip>
                );
              })}
            </div>
            <Composer
              id={composerKey}
              placeholder="Send a follow-up to selected attempts…"
              root={rootPath}
              projectRoot={rootPath}
              commands={NO_COMMANDS}
              history={history}
              config={NO_CONFIG}
              onSubmit={(now) => submitFollowUp(now)}
              disabled={!canSend(composer) || sending}
              actions={
                <SubmitButton
                  label="Send"
                  pending={sending}
                  disabled={!canSend(composer) || sending}
                  onClick={() => submitFollowUp(false)}
                />
              }
            />
          </div>
        </div>
      )}

      {mode === "scorecard" && (
        <div className={styles.scorecardWrap}>
          <div className={styles.scorecardInner}>
            {!judge && (
              <div className={styles.judgeSetupCard}>
                <h2 className={styles.verdictHeadline}>
                  <T>Evaluate Attempts with Judge</T>
                </h2>
                <p className={styles.verdictSummary}>
                  <T>
                    Run a read-only judge model to compare each attempt's implementation, test verification, and code
                    quality.
                  </T>
                </p>
                <div className={styles.judgeControls}>
                  <Select
                    variant="framed"
                    aria-label="Judge agent"
                    value={judgeProvider?.id ?? null}
                    options={providerOptions}
                    onChange={(id) => {
                      setJudgeProviderId(id);
                      setJudgeModelVal(null);
                    }}
                  />
                  {judgeModelOpt && judgeModelOpt.values.length > 0 && (
                    <Select
                      variant="framed"
                      aria-label="Judge model"
                      value={effectiveJudgeModel}
                      options={judgeModelOpt.values.map((v) => ({
                        value: v.value,
                        label: v.name || v.value,
                        verbatim: true,
                      }))}
                      onChange={setJudgeModelVal}
                    />
                  )}
                  <Button
                    variant="primary"
                    icon="scale"
                    disabled={counts.working > 0 || counts.needsInput > 0 || startingJudge || !judgeProvider}
                    onClick={() => void triggerJudge()}
                  >
                    {startingJudge ? "Starting…" : "Run Judge"}
                  </Button>
                </div>
                {(counts.working > 0 || counts.needsInput > 0) && (
                  <p className={styles.advisoryNote}>
                    <T>Wait for all attempts to finish before running the judge.</T>
                  </p>
                )}
              </div>
            )}

            {judge && isBusy(judge.status) && (
              <div className={styles.verdictCard}>
                <div className={styles.verdictHeader}>
                  <span className={styles.headerMeta}>
                    <Spinner size={14} />
                    <span>{tx("Judging attempts…")}</span>
                    {judge.batch?.label && <span>{`· ${judge.batch.label}`}</span>}
                  </span>
                  <Button variant="secondary" size="small" icon="stop" onClick={() => void cancelTask(judge.id)}>
                    Stop
                  </Button>
                </div>
                <div className={styles.judgeStreamBox}>
                  <Stream
                    task={judge}
                    entries={judgeEntries}
                    revision={judgeRevision}
                    loadError={undefined}
                    subagent={null}
                    rootCardIndex={undefined}
                    onOpenSubagent={() => {}}
                    finding={false}
                    findFocus={0}
                    fontZoom={fontZoom}
                    onCloseFind={() => {}}
                    drafts={judgeDrafts}
                  />
                </div>
              </div>
            )}

            {judge && !isBusy(judge.status) && scorecard && (
              <>
                <div className={styles.verdictCard}>
                  <div className={styles.verdictHeader}>
                    <div>
                      <h2 className={styles.verdictHeadline}>{scorecard.headline || tx("Comparison Verdict")}</h2>
                    </div>
                    <div className={styles.verdictButtons}>
                      {scorecard.recommendedAttempt != null &&
                        attempts[scorecard.recommendedAttempt - 1] &&
                        (() => {
                          const num = scorecard.recommendedAttempt!;
                          const recTask = attempts[num - 1]!;
                          return (
                            <>
                              <Button variant="secondary" size="small" onClick={() => openTask(recTask.id)}>
                                {tx`Open Attempt ${num}`}
                              </Button>
                              {recTask.isolation === "worktree" && !recTask.applied && (
                                <Button
                                  variant="primary"
                                  size="small"
                                  icon="check"
                                  onClick={() => void handleAcceptOrSwap(recTask)}
                                >
                                  {acceptedTask ? "Swap to Recommended" : "Accept Recommended"}
                                </Button>
                              )}
                            </>
                          );
                        })()}
                      <Button variant="secondary" size="small" onClick={() => void triggerJudge()}>
                        Re-run Judge
                      </Button>
                    </div>
                  </div>
                  {scorecard.summary && <p className={styles.verdictSummary}>{scorecard.summary}</p>}
                </div>

                <div className={styles.tableCard}>
                  <div className={clsx(styles.tableHeader, !showTokens && styles.noTokens)}>
                    <span>
                      <T>Attempt</T>
                    </span>
                    <span>
                      <T>Changes</T>
                    </span>
                    <span>
                      <T>Time</T>
                    </span>
                    {showTokens && (
                      <span>
                        <T>Tokens</T>
                      </span>
                    )}
                    <span />
                  </div>
                  {attempts.map((a, idx) => {
                    const num = idx + 1;
                    const verdict = scorecard.attempts.find((item) => item.attempt === num);
                    const isRec = scorecard.recommendedAttempt === num;
                    const isExpanded = expandedAttempt === num;
                    const dur = taskActiveDurationMs(entriesMap.get(a.id));
                    const tok = tokenTotalOf(a);
                    const fileChanges = changesMap.get(a.id) ?? [];
                    const addSum = fileChanges.reduce((s, c) => s + c.added, 0);
                    const remSum = fileChanges.reduce((s, c) => s + c.removed, 0);
                    return (
                      <div key={a.id} className={styles.scoreRowGroup}>
                        <button
                          type="button"
                          className={clsx(styles.scoreRow, !showTokens && styles.noTokens)}
                          aria-expanded={isExpanded}
                          onClick={() => setExpandedAttempt(isExpanded ? null : num)}
                        >
                          <span className={styles.scoreAttemptCell}>
                            <Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={12} />
                            <Icon name={agentIcon(a.provider, providers)} size={14} />
                            <span className={styles.tileName}>{attemptDisplayLabel(a, idx)}</span>
                            {isRec && (
                              <span className={clsx(styles.tag, styles.tagRecommended)}>{tx("Recommended")}</span>
                            )}
                            {a.applied && (
                              <span className={clsx(styles.tag, styles.tagAccepted)}>{tx("Accepted")}</span>
                            )}
                          </span>
                          <span className={styles.metricBarCell}>
                            {fileChanges.length > 0 ? (
                              <>
                                <span className={styles.added}>{`+${addSum}`}</span>
                                <span className={styles.removed}>{`-${remSum}`}</span>
                              </>
                            ) : (
                              <span>—</span>
                            )}
                          </span>
                          <span className={styles.metricBarCell}>
                            <span>{formatDurationShort(dur)}</span>
                            <span className={styles.metricTrack}>
                              <span
                                className={styles.metricFill}
                                style={{ width: `${Math.min(100, Math.round((dur / maxDurationMs) * 100))}%` }}
                              />
                            </span>
                          </span>
                          {showTokens && (
                            <span className={styles.metricBarCell}>
                              <span>{formatTokensShort(tok)}</span>
                              <span className={styles.metricTrack}>
                                <span
                                  className={styles.metricFill}
                                  style={{ width: `${Math.min(100, Math.round((tok / maxTokens) * 100))}%` }}
                                />
                              </span>
                            </span>
                          )}
                          <span className={styles.tileIndex}>{`#${num}`}</span>
                        </button>
                        {isExpanded && verdict && (
                          <div className={styles.scoreExpanded}>
                            <div className={styles.rationaleGrid}>
                              {verdict.solution && (
                                <>
                                  <span className={styles.rationaleKey}>
                                    <T>Solution</T>
                                  </span>
                                  <span className={styles.rationaleVal}>{verdict.solution}</span>
                                </>
                              )}
                              {verdict.comparison && (
                                <>
                                  <span className={styles.rationaleKey}>
                                    <T>Comparison</T>
                                  </span>
                                  <span className={styles.rationaleVal}>{verdict.comparison}</span>
                                </>
                              )}
                              {verdict.validation && (
                                <>
                                  <span className={styles.rationaleKey}>
                                    <T>Validation</T>
                                  </span>
                                  <span className={styles.rationaleVal}>{verdict.validation}</span>
                                </>
                              )}
                              {verdict.codeQuality && (
                                <>
                                  <span className={styles.rationaleKey}>
                                    <T>Code quality</T>
                                  </span>
                                  <span className={styles.rationaleVal}>{verdict.codeQuality}</span>
                                </>
                              )}
                            </div>
                            <div className={styles.checksRow}>
                              <CheckPill label="Tests" state={verdict.checks.tests} />
                              <CheckPill label="Build" state={verdict.checks.build} />
                              <CheckPill label="Lint" state={verdict.checks.lint} />
                            </div>
                            <div className={styles.verdictButtons}>
                              <Button variant="secondary" size="small" onClick={() => openTask(a.id)}>
                                {tx`Open Attempt ${num}`}
                              </Button>
                              {fileChanges.length > 0 && (
                                <Button
                                  variant="secondary"
                                  size="small"
                                  onClick={() => {
                                    setChangesFocusTaskId(a.id);
                                    setMode("changes");
                                  }}
                                >
                                  View Changes
                                </Button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <p className={styles.advisoryNote}>
                  <T>Judge evaluation is advisory — review code changes and run tests before committing.</T>
                  {judgeTokens > 0 && ` · ${tx`Judge tokens: ${formatTokensShort(judgeTokens)}`}`}
                </p>
              </>
            )}

            {judge && !isBusy(judge.status) && !scorecard && (
              <div className={styles.verdictCard}>
                <div className={styles.verdictHeader}>
                  <h2 className={styles.verdictHeadline}>{judge.title}</h2>
                  <div className={styles.verdictButtons}>
                    <Button variant="secondary" size="small" onClick={() => openTask(judge.id)}>
                      Open Judge Session
                    </Button>
                    <Button variant="secondary" size="small" onClick={() => void triggerJudge()}>
                      Re-run Judge
                    </Button>
                  </div>
                </div>
                <div className={styles.judgeTranscriptBox}>
                  <Stream
                    task={judge}
                    entries={judgeEntries}
                    revision={judgeRevision}
                    loadError={undefined}
                    subagent={null}
                    rootCardIndex={undefined}
                    onOpenSubagent={() => {}}
                    finding={false}
                    findFocus={0}
                    fontZoom={fontZoom}
                    onCloseFind={() => {}}
                    drafts={judgeDrafts}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {mode === "changes" && (
        <ComparisonChangesView
          batchId={batchId}
          attempts={attempts}
          focusTaskId={changesFocusTaskId}
          acceptedTaskId={acceptedTask?.id ?? null}
          onAcceptOrSwap={(t) => void handleAcceptOrSwap(t)}
          onUnaccept={(t) => void handleUnaccept(t)}
        />
      )}
      <AgentFontZoomIndicator indicator={indicator} />
    </div>
  );
}
