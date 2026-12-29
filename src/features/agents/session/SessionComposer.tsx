import { limitKey } from "../storeState";
import type {
  AgentBackgroundTask,
  AgentChange,
  AgentCommand,
  AgentCommit,
  AgentConfigOption,
  AgentEntry,
  AgentQueued,
  AgentRecordedChange,
  AgentTask,
  SendKey,
  SessionSchedule_Serialize as SessionSchedule,
} from "@/bindings";
import { executeAction } from "@/platform/actions";
import { WorkspaceActions } from "@/phone/WorkspaceViews";
import { tx, useTx } from "@/platform/i18n";
import { isMacHost } from "@/platform/keymap";
import { isErrorKind } from "@/platform/ipc";
import { basename, useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import {
  Button,
  Icon,
  IconButton,
  Menu,
  Select,
  T,
  fileIconName,
  tooltipAttrs,
  type IconName,
  type MenuItem,
  type SelectOption,
} from "@/ui";
import { editorService, notifications, usePaneShown } from "@/workbench/contributions";
import clsx from "clsx";
import { Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { PhoneSession, isOpenRequest } from "../phoneTasks";
import { Composer } from "../Composer";
import { ComposerConfigPickers } from "../ConfigPickers";
import { HermesProfilePicker } from "../HermesProfilePicker";
import { McpPicker } from "../McpPicker";
import { MemoryPicker } from "../MemoryPicker";
import { summarizeEntriesUsage, type ObservabilityFacet } from "../observabilityModel";
import type { PickerAnchor } from "../SessionPicker";
import { SkillsPicker } from "../SkillsPicker";
import styles from "../Session.module.css";
import autoStyles from "../Automations.module.css";
import { SubmitButton } from "../SubmitButton";
import { useAgentSettings } from "@/platform/agentSettings";
import {
  defaultAutomationsBackend,
  formatLoopInterval,
  formatShortTimestamp,
  openAutomationDialog,
  parseScheduleSlashCommand,
  refreshAutomations,
  useAutomations,
  useAutomationsSync,
} from "../automationsModel";
import {
  canSend,
  emptyDraft,
  isPerModelOption,
  queuedPromptText,
  retryParts,
  untilReset,
  type ComposerDraft,
  UNREPORTED_MODEL,
  withCustomModels,
} from "../composerModel";
import { formatDuration } from "../conversation";
import { useEffortFocus } from "../effortFocus";
import { hideEdits, useEditsHidden } from "../hiddenEdits";
import {
  age,
  interruptionBannerText,
  isBusy,
  isInterrupted,
  isWaitingForNetwork,
  modelShortName,
  providerLogo,
  subagentStatusLabel,
  subagentSummaryTitle,
  subagentWorking,
  type SubagentEntry,
} from "../model";
import { deriveRecordedChangesFromEntries, recordedPathKey } from "../recordedChanges";
import { asksInCard, type PermissionEntry } from "../permission";
import { ClaudeStatusline } from "../statusline/ClaudeStatusline";
import {
  agentIcon,
  cancelQueuedEdit,
  clearQueuedEdit,
  dismissInterruptedTask,
  stopTask,
  editQueued,
  refreshTaskModels,
  replySettings,
  promptOf,
  NO_COMMANDS,
  customModels,
  draftConfig,
  refreshModelsForProvider,
  removeQueued,
  resumeTask,
  sendMessage,
  sendQueuedNow,
  setTaskConfig,
  setTaskMcpOverrides,
  setTaskMemoryOverrides,
  setTaskRecoveryWindow,
  setTaskSkillOverrides,
  stopBackgroundTask,
  updateComposer,
  useAgentCommands,
  useAgents,
} from "../store";
import { acceptTaskFile, openChangeDiff, openRecordedChangeDiff, rollbackTaskFile } from "./ChangesTab";
import { BackgroundOutput } from "./BackgroundOutput";
import { ContextMeter } from "./ContextMeter";
import { PermissionLine } from "./QuestionForm";
import { Elapsed } from "./WorkingRow";
import { useNow } from "./shared";
import { useSwarmMentions } from "../swarmMentions";
import { stripSwarmCommand } from "../swarm";
import { SwarmToggle, useSwarmAvailable } from "../SwarmToggle";
import { isReadOnlyChange } from "../worktreePath";
import { PlanList, SubagentStatusIcon } from "./toolEntries";

const SWARM_HINT = "<task>";

const STOP_PENDING_MAX_MS = 10_000;
/** Ignore stray clicks on the button that replaces Stop right after cancellation lands. */
const STOP_LANDED_CLICK_GUARD_MS = 500;

type StopPhase = "pending" | "timedOut" | "landed" | null;

function useStopPhase(taskId: string, canStop: boolean) {
  const [phase, setPhase] = useState<{ taskId: string; value: StopPhase }>({ taskId, value: null });
  const stopPhase = phase.taskId === taskId ? phase.value : null;
  if ((stopPhase === "pending" || stopPhase === "timedOut") && !canStop) {
    setPhase({ taskId, value: "landed" });
  } else if (stopPhase === "landed" && canStop) {
    setPhase({ taskId, value: null });
  }
  const setStopPhase = (value: StopPhase) => setPhase({ taskId, value });

  useEffect(() => {
    if (stopPhase === "pending") {
      const timer = window.setTimeout(
        () => setPhase((p) => (p.taskId === taskId && p.value === "pending" ? { taskId, value: "timedOut" } : p)),
        STOP_PENDING_MAX_MS,
      );
      return () => window.clearTimeout(timer);
    }
    if (stopPhase === "landed") {
      const timer = window.setTimeout(
        () => setPhase((p) => (p.taskId === taskId && p.value === "landed" ? { taskId, value: null } : p)),
        STOP_LANDED_CLICK_GUARD_MS,
      );
      return () => window.clearTimeout(timer);
    }
  }, [taskId, stopPhase]);

  return [stopPhase, setStopPhase] as const;
}

/** Tracks whether the alternate-send modifier (⌘/Ctrl in Enter mode, or ⌘⇧/Ctrl+Shift in Mod+Enter mode) is held. */
function useAlternateModifier(active: boolean, sendWith: SendKey): boolean {
  const [held, setHeld] = useState(false);
  const [prevActive, setPrevActive] = useState(active);
  if (prevActive !== active) {
    setPrevActive(active);
    if (!active && held) setHeld(false);
  }
  useEffect(() => {
    if (!active) return;
    const matches = (e: KeyboardEvent) => {
      const mod = isMacHost() ? e.metaKey : e.ctrlKey;
      return sendWith === "enter" ? mod : mod && e.shiftKey;
    };
    const onKey = (e: KeyboardEvent) => setHeld(matches(e));
    const reset = () => setHeld(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      window.removeEventListener("blur", reset);
    };
  }, [active, sendWith]);
  return active && held;
}

const SESSION_WINDOW_OPTIONS: readonly SelectOption<string>[] = [
  { value: "default", label: "Default window" },
  { value: "0", label: "Off (ask)" },
  { value: "15", label: "15m window" },
  { value: "60", label: "1h window" },
  { value: "240", label: "4h window" },
  { value: "1440", label: "24h window" },
];

function RecoveryWindowPicker({ task }: { task: AgentTask }) {
  const tx = useTx();
  const value = task.recoveryWindowMins == null ? "default" : String(task.recoveryWindowMins);
  return (
    <Select
      variant="chip"
      aria-label={tx("Session recovery window")}
      title="Auto-retry window on network drop"
      value={value}
      options={SESSION_WINDOW_OPTIONS}
      onChange={(next) => {
        const mins = next === "default" ? null : Number(next);
        void setTaskRecoveryWindow(task.id, mins).catch((e: unknown) =>
          notifications().notify({
            level: "error",
            title: tx("Couldn't change the setting"),
            body: String(e),
          }),
        );
      }}
    />
  );
}

function InterruptedBanner({ task }: { task: AgentTask }) {
  const tx = useTx();
  const [resuming, setResuming] = useState(false);
  const intr = task.interrupted!;
  return (
    <div className={styles.banner} role="status">
      <Icon name="pause" size={14} className={styles.bannerIcon} />
      <span className={styles.bannerText}>
        {tx(interruptionBannerText(intr.reason, intr.wasWaitingForInput))}{" "}
        <span className={styles.bannerMeta}>{age(intr.atMs ?? 0)}</span>
      </span>
      <div className={styles.bannerActions}>
        {intr.reason !== "cursorCapacity" && <RecoveryWindowPicker task={task} />}
        <Button
          size="small"
          variant="primary"
          icon="agent-resume"
          disabled={resuming}
          onClick={() => {
            setResuming(true);
            void resumeTask(task.id)
              .catch((e: unknown) =>
                notifications().notify({
                  level: "error",
                  title: tx("Couldn't resume agent tasks"),
                  body: String(e),
                }),
              )
              .finally(() => setResuming(false));
          }}
        >
          {intr.reason === "cursorCapacity" ? <T>Retry</T> : <T>Resume</T>}
        </Button>
        <IconButton
          icon="close"
          size="small"
          title="Dismiss"
          onClick={() => void dismissInterruptedTask(task.id).catch(() => {})}
        />
      </div>
    </div>
  );
}

function WaitingForNetworkBanner({ task }: { task: AgentTask }) {
  const tx = useTx();
  const now = useNow(1000);
  const retry = task.retry!;
  const { wait } = retryParts(retry, now);
  const remaining = formatDuration(Math.max(0, (retry.deadlineMs ?? now) - now));
  return (
    <div className={styles.banner} role="status">
      <Icon name="clock" size={14} className={styles.bannerIcon} />
      <span className={styles.bannerText} title={retry.error ?? undefined}>
        {wait > 0
          ? tx`Connection lost — probing in ${wait}s (auto-retry window: ${remaining})`
          : tx`Connection lost — checking connectivity (auto-retry window: ${remaining})`}
      </span>
      <div className={styles.bannerActions}>
        <RecoveryWindowPicker task={task} />
        <Button
          size="small"
          variant="primary"
          icon="agent-resume"
          onClick={() =>
            void resumeTask(task.id).catch((e: unknown) =>
              notifications().notify({
                level: "error",
                title: tx("Couldn't resume agent tasks"),
                body: String(e),
              }),
            )
          }
        >
          <T>Resume Now</T>
        </Button>
        <Button size="small" icon="stop" onClick={() => void stopTask(task.id).catch(() => {})}>
          <T>Stop</T>
        </Button>
      </div>
    </div>
  );
}

/**
 * Unified Activity bar attached flush above the composer: priority-ordered live state only
 * (1. pending approval, 2. plan + edits summary with inline drawers, 3. running subagents,
 * background tasks, schedules, and queued messages). Disappears completely when empty.
 */
function ActivityBar({
  task,
  entries,
  changes,
  recordedChanges,
  commits,
  schedules,
  onOpenChanges,
  onOpenSubagent,
  sendQueuedKey,
}: {
  task: AgentTask;
  entries: AgentEntry[] | null;
  changes: AgentChange[] | null;
  recordedChanges?: AgentRecordedChange[];
  commits: readonly AgentCommit[];
  schedules: readonly SessionSchedule[];
  onOpenChanges: () => void;
  onOpenSubagent: (id: string) => void;
  /** The key that sends the oldest queued message from an empty composer, when it does. */
  sendQueuedKey?: string;
}) {
  const tx = useTx();
  const projectRoot = useProject((s) => s.project?.root ?? null);
  const phone = useContext(PhoneSession);
  const pending =
    !phone && entries?.find((e): e is PermissionEntry => e.type === "permission" && !e.chosen && !asksInCard(e));
  const plan = entries?.findLast((e): e is Extract<AgentEntry, { type: "plan" }> => e.type === "plan");
  const [drawer, setDrawer] = useState<"plan" | "edits" | "recorded" | "subagents" | null>(null);
  /** The background task whose output is open; it stays listed when it ends, until it is closed. */
  const [openOutput, setOpenOutput] = useState<{ task: string; background: AgentBackgroundTask } | null>(null);
  const done = plan?.items.filter((i) => i.status === "completed").length ?? 0;
  const planShown = !!plan && plan.items.length > 0 && done < plan.items.length;
  const activeStep = plan?.items.find((i) => i.status === "in_progress")?.content ?? null;

  const changeCount = changes?.length ?? 0;
  const rollbackableChanges = useMemo(
    () => (changes ?? []).filter((c) => !isReadOnlyChange(task, c, projectRoot)),
    [changes, task, projectRoot],
  );
  const commitCount = commits.length;
  const extraRecorded = useMemo(() => {
    if (changes === null) return [];
    const base = recordedChanges ?? (entries ? deriveRecordedChangesFromEntries(entries, task.cwd) : []);
    if (!base.length) return [];
    if (changeCount === 0 && commitCount === 0) return base;
    const covered = new Set<string>();
    for (const c of changes) covered.add(recordedPathKey(c.path));
    for (const commit of commits) {
      for (const f of commit.files) covered.add(recordedPathKey(f.path));
    }
    return base.filter((r) => !covered.has(recordedPathKey(r.path)));
  }, [changes, changeCount, commitCount, commits, recordedChanges, entries, task.cwd]);
  const recordedCount = extraRecorded.length;
  const recordedOnly = changeCount === 0 && commitCount === 0 && recordedCount > 0;
  const added = changes?.reduce((n, c) => n + c.added, 0) ?? 0;
  const removed = changes?.reduce((n, c) => n + c.removed, 0) ?? 0;
  const recordedAdded = extraRecorded.reduce((n, c) => n + c.added, 0);
  const recordedRemoved = extraRecorded.reduce((n, c) => n + c.removed, 0);
  const editsHidden = useEditsHidden(task.id, entries) && task.isolation !== "worktree";
  const hasEdits =
    (changeCount > 0 || commitCount > 0 || recordedCount > 0) &&
    !editsHidden &&
    !(phone && entries?.some(isOpenRequest));

  const subagents = (entries ?? []).filter((e): e is SubagentEntry => e.type === "subagent");
  const subagentsWorking = subagents.filter((e) => subagentWorking(e.status)).length;
  const now = useNow(subagentsWorking > 0 ? 1000 : 60_000);
  const running = (task.background ?? []).filter((b) => b.kind !== "local_agent");
  const open = openOutput?.task === task.id ? openOutput.background : null;
  const background = open && !running.some((b) => b.id === open.id) ? [open, ...running] : running;
  const hasSummaryRow = planShown || hasEdits || subagents.length > 0;
  const hasAnything =
    !!pending ||
    hasSummaryRow ||
    background.length > 0 ||
    schedules.length > 0 ||
    task.queue.length > 0 ||
    !!task.steering?.length;

  if (!hasAnything) return null;

  const openDrawer =
    (drawer === "plan" && planShown) ||
    (drawer === "edits" && hasEdits && changeCount > 0) ||
    (drawer === "recorded" && hasEdits && recordedCount > 0) ||
    (drawer === "subagents" && subagents.length > 0)
      ? drawer
      : null;
  const filesLabel =
    changeCount > 0
      ? tx(changeCount === 1 ? "1 changed file" : "{count} changed files").replace("{count}", String(changeCount))
      : "";
  const recordedLabel =
    recordedCount > 0
      ? tx(recordedCount === 1 ? "1 edited file" : "{count} edited files").replace("{count}", String(recordedCount))
      : "";
  const commitsLabel =
    commitCount > 0
      ? tx(commitCount === 1 ? "1 commit" : "{count} commits").replace("{count}", String(commitCount))
      : "";
  const subagentsLabel =
    subagents.length > 0
      ? tx(subagents.length === 1 ? "1 subagent" : "{count} subagents").replace("{count}", String(subagents.length))
      : "";

  return (
    <div className={styles.activityBar} data-testid="activity-bar">
      {pending && <PendingPermission task={task} entry={pending} />}
      {hasSummaryRow && (
        <div className={styles.activityStrip}>
          <div className={styles.activityStripMain}>
            {planShown && (
              <button
                type="button"
                className={styles.activityChip}
                aria-expanded={openDrawer === "plan"}
                onClick={() => setDrawer((d) => (d === "plan" ? null : "plan"))}
              >
                <Icon
                  name="chevron-right"
                  size={11}
                  className={clsx(styles.activityChevron, openDrawer === "plan" && styles.activityChevronOpen)}
                />
                <Icon name="todo" size={12} />
                <span className={styles.activityChipText}>
                  {activeStep ? activeStep : tx`Plan ${done}/${plan.items.length}`}
                </span>
                {activeStep && (
                  <span className={styles.muted}>
                    {done}/{plan.items.length}
                  </span>
                )}
              </button>
            )}
            {planShown && hasEdits && <span className={styles.activitySep} aria-hidden="true" />}
            {hasEdits && changeCount > 0 && (
              <button
                type="button"
                className={styles.activityChip}
                aria-expanded={openDrawer === "edits"}
                title={filesLabel}
                onClick={() => setDrawer((d) => (d === "edits" ? null : "edits"))}
              >
                <Icon
                  name="chevron-right"
                  size={11}
                  className={clsx(styles.activityChevron, openDrawer === "edits" && styles.activityChevronOpen)}
                />
                <Icon name="edit" size={12} />
                <span className={styles.activityChipText}>{filesLabel}</span>
                {added > 0 && <span className={styles.added}>+{added}</span>}
                {removed > 0 && <span className={styles.removed}>−{removed}</span>}
              </button>
            )}
            {hasEdits && recordedCount > 0 && (
              <button
                type="button"
                className={styles.activityChip}
                aria-expanded={openDrawer === "recorded"}
                title={recordedLabel}
                onClick={() => setDrawer((d) => (d === "recorded" ? null : "recorded"))}
              >
                <Icon
                  name="chevron-right"
                  size={11}
                  className={clsx(styles.activityChevron, openDrawer === "recorded" && styles.activityChevronOpen)}
                />
                <Icon name="edit" size={12} />
                <span className={styles.activityChipText}>{recordedLabel}</span>
                {recordedAdded > 0 && <span className={styles.added}>+{recordedAdded}</span>}
                {recordedRemoved > 0 && <span className={styles.removed}>−{recordedRemoved}</span>}
              </button>
            )}
            {hasEdits && commitCount > 0 && (
              <button type="button" className={styles.activityChip} title={commitsLabel} onClick={onOpenChanges}>
                <Icon name="commit" size={12} />
                <span className={styles.activityChipText}>{commitsLabel}</span>
              </button>
            )}
            {subagents.length > 0 && (
              <button
                type="button"
                className={styles.activityChip}
                aria-expanded={openDrawer === "subagents"}
                title={subagentsLabel}
                onClick={() => setDrawer((d) => (d === "subagents" ? null : "subagents"))}
              >
                <Icon
                  name="chevron-right"
                  size={11}
                  className={clsx(styles.activityChevron, openDrawer === "subagents" && styles.activityChevronOpen)}
                />
                <Icon name="toolwindow-hierarchy" size={12} />
                <span className={styles.activityChipText}>{subagentsLabel}</span>
                {subagentsWorking > 0 && (
                  <span className={styles.muted}>
                    {tx("{count} running").replace("{count}", String(subagentsWorking))}
                  </span>
                )}
              </button>
            )}
          </div>
          {hasEdits && (
            <div className={styles.activityStripActions}>
              {changes && changes.length > 0 && (
                <>
                  {task.isolation === "worktree" && (
                    <IconButton
                      size="small"
                      icon="check"
                      title="Accept All Changes…"
                      onClick={() =>
                        void acceptTaskFile(
                          task,
                          changes.map((c) => c.relPath),
                        )
                      }
                    />
                  )}
                  {rollbackableChanges.length > 0 && (
                    <IconButton
                      size="small"
                      icon="revert"
                      title={
                        task.expiredCheckpoints?.baseline
                          ? "File rollback is unavailable because this checkpoint expired."
                          : "Rollback All Changes…"
                      }
                      disabled={task.expiredCheckpoints?.baseline}
                      onClick={() =>
                        void rollbackTaskFile(
                          task,
                          rollbackableChanges.map((c) => c.relPath),
                        )
                      }
                    />
                  )}
                </>
              )}
              {recordedOnly && task.expiredCheckpoints?.baseline && (
                <IconButton
                  size="small"
                  icon="revert"
                  title="File rollback is unavailable because this checkpoint expired."
                  disabled
                />
              )}
              <button type="button" className={styles.activityAction} onClick={onOpenChanges}>
                <T>Review</T>
              </button>
              {task.isolation !== "worktree" && entries && !isBusy(task.status) && (
                <IconButton
                  size="small"
                  icon="close"
                  title="Hide Until the Next Message"
                  onClick={(e) => {
                    const composer = e.currentTarget.closest(`.${styles.composerArea}`);
                    hideEdits(task.id, entries);
                    composer?.querySelector<HTMLElement>(".cm-content")?.focus({ preventScroll: true });
                  }}
                />
              )}
            </div>
          )}
        </div>
      )}
      {openDrawer === "plan" && plan && (
        <div className={styles.activityDrawer}>
          <PlanList items={plan.items} explanation={plan.explanation} />
        </div>
      )}
      {openDrawer === "recorded" && recordedCount > 0 && (
        <div className={styles.activityDrawer}>
          {extraRecorded.map((c) => {
            const rel = c.relPath || c.path;
            const name = basename(rel);
            const slash = rel.lastIndexOf("/");
            const dir = slash > 0 ? rel.slice(0, slash) : "";
            return (
              <div key={c.path} className={styles.activityFileRow}>
                <button
                  type="button"
                  className={styles.activityFileMain}
                  title={rel}
                  onClick={() =>
                    c.hasBefore
                      ? void openRecordedChangeDiff(task, c.path)
                      : void editorService().openFile(c.path, { focus: true })
                  }
                >
                  <Icon name={fileIconName(name, c.path)} size={13} className={styles.activityFileIcon} />
                  <span className={styles.activityFileName}>{name}</span>
                  {dir && <span className={styles.activityFileDir}>{dir}</span>}
                  <span className={styles.activityFileStats}>
                    {c.added > 0 && <span className={styles.added}>+{c.added}</span>}
                    {c.removed > 0 && <span className={styles.removed}>−{c.removed}</span>}
                  </span>
                </button>
                <span className={styles.activityFileActions}>
                  {c.hasBefore ? (
                    <IconButton
                      size="small"
                      icon="history"
                      title="View Before Task"
                      onClick={() => void openRecordedChangeDiff(task, c.path)}
                    />
                  ) : (
                    <IconButton
                      size="small"
                      icon="file"
                      title="Open File"
                      onClick={() => void editorService().openFile(c.path, { focus: true })}
                    />
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {openDrawer === "edits" && changes && changes.length > 0 && (
        <div className={styles.activityDrawer}>
          {changes.map((c) => {
            const rel = c.relPath || c.path;
            const name = basename(rel);
            const slash = rel.lastIndexOf("/");
            const dir = slash > 0 ? rel.slice(0, slash) : "";
            return (
              <div key={c.path} className={styles.activityFileRow}>
                <button
                  type="button"
                  className={styles.activityFileMain}
                  title={rel}
                  onClick={() => void openChangeDiff(task, c.path)}
                >
                  <Icon name={fileIconName(name, c.path)} size={13} className={styles.activityFileIcon} />
                  <span className={styles.activityFileName}>{name}</span>
                  {dir && <span className={styles.activityFileDir}>{dir}</span>}
                  <span className={styles.activityFileStats}>
                    {c.added > 0 && <span className={styles.added}>+{c.added}</span>}
                    {c.removed > 0 && <span className={styles.removed}>−{c.removed}</span>}
                  </span>
                </button>
                <span className={styles.activityFileActions}>
                  {task.isolation === "worktree" && (
                    <IconButton
                      size="small"
                      icon="check"
                      title="Accept Changes"
                      onClick={() => void acceptTaskFile(task, c.relPath)}
                    />
                  )}
                  {!isReadOnlyChange(task, c, projectRoot) && (
                    <IconButton
                      size="small"
                      icon="revert"
                      title={
                        task.expiredCheckpoints?.baseline
                          ? "File rollback is unavailable because this checkpoint expired."
                          : "Rollback Changes"
                      }
                      disabled={task.expiredCheckpoints?.baseline}
                      onClick={() => void rollbackTaskFile(task, c.relPath)}
                    />
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {openDrawer === "subagents" && subagents.length > 0 && (
        <div className={styles.activityDrawer} data-testid="subagent-drawer">
          {subagents.map((sub) => {
            const title = subagentSummaryTitle(sub);
            const time = sub.startedMs == null ? null : Math.max(0, (sub.endedMs ?? now) - sub.startedMs);
            return (
              <div key={sub.id} className={styles.activityFileRow}>
                <button
                  type="button"
                  className={styles.activityFileMain}
                  title={[title, sub.model ? modelShortName(sub.model) : null, sub.activity]
                    .filter(Boolean)
                    .join("\n")}
                  onClick={() => onOpenSubagent(sub.id)}
                >
                  <SubagentStatusIcon status={sub.status} />
                  <span className={styles.subagentRowTitle}>{title}</span>
                  <span className={styles.subagentRowStatus}>{tx(subagentStatusLabel(sub.status))}</span>
                  <span className={styles.subagentRowTime}>{time != null ? formatDuration(time) : null}</span>
                </button>
              </div>
            );
          })}
        </div>
      )}
      {background.length > 0 && (
        <BackgroundTasks
          key={task.id}
          task={task}
          listed={background}
          open={open}
          setOpen={(next) => setOpenOutput(next && { task: task.id, background: next })}
        />
      )}
      {schedules.length > 0 && <SessionScheduleStrip schedules={schedules} />}
      {(task.queue.length > 0 || !!task.steering?.length) && <Queue task={task} sendKey={sendQueuedKey} />}
    </div>
  );
}

/** The approval the agent waits for, with its answers on 1, 2, 3… */
function PendingPermission({ task, entry }: { task: AgentTask; entry: PermissionEntry }) {
  const ref = useRef<HTMLDivElement>(null);
  const shown = usePaneShown();
  useEffect(() => {
    if (!shown) return;
    const onKey = (e: KeyboardEvent) => {
      const el = ref.current;
      if (!el || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      // Only while this session holds the focus: keys typed elsewhere never answer for it.
      if (!target || !el.closest(`.${styles.session}`)?.contains(target)) return;
      if (target.closest("input, textarea, [contenteditable='true'], .cm-editor")) return;
      const n = Number(e.key);
      if (!Number.isInteger(n) || n < 1) return;
      const button = el.querySelectorAll<HTMLButtonElement>(`.${styles.permissionOption}`)[n - 1];
      if (!button || button.disabled) return;
      e.preventDefault();
      button.click();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown]);
  // Answered, the card goes: the focus it had moves on to the composer.
  useLayoutEffect(() => {
    const el = ref.current;
    const area = el?.closest(`.${styles.composerArea}`);
    return () => {
      if (!el?.contains(document.activeElement) && document.activeElement !== document.body) return;
      requestAnimationFrame(() => {
        if (document.activeElement === document.body || !document.activeElement?.isConnected)
          area?.querySelector<HTMLElement>(".cm-content")?.focus({ preventScroll: true });
      });
    };
  }, []);
  return (
    <div ref={ref} className={styles.trayAsk}>
      <PermissionLine task={task} entry={entry} />
    </div>
  );
}

export function SessionComposer({
  task,
  focusRequest,
  focusRoot,
  entries,
  changes,
  recordedChanges,
  commits,
  onOpenChanges,
  onOpenSubagent,
  onOpenUsageFacet,
}: {
  task: AgentTask;
  focusRequest: number;
  focusRoot: RefObject<HTMLDivElement | null>;
  entries: AgentEntry[] | null;
  changes: AgentChange[] | null;
  recordedChanges?: AgentRecordedChange[];
  commits: readonly AgentCommit[];
  onOpenChanges: () => void;
  onOpenSubagent: (id: string) => void;
  onOpenUsageFacet?: (facet: ObservabilityFacet) => void;
}) {
  const entryUsage = useMemo(() => summarizeEntriesUsage(entries), [entries]);
  const t = useTx();
  const { sendWith, whileRunning } = useAgentSettings();
  const project = useProject((s) => s.project);
  const remote = useRemote((s) => s.session !== null);
  const composer = useAgents((s) => s.composers.get(task.id)) ?? emptyDraft();
  const providers = useAgents((s) => s.providers);
  const coordinates = task.swarm?.member === "coordinator";
  const showSwarmOption = !remote && !task.swarm && !task.remote;
  const canStartSwarm = showSwarmOption && task.status !== "archived";
  const swarmAvailable = useSwarmAvailable(showSwarmOption);
  const swarmPrompt = canStartSwarm ? stripSwarmCommand(composer.text) : null;
  const swarmOn = canStartSwarm && (!!composer.swarm || swarmPrompt !== null);
  const setSwarm = (on: boolean) => {
    updateComposer(task.id, { swarm: on || undefined });
    const rest = stripSwarmCommand(composer.text);
    if (!on && rest !== null) updateComposer(task.id, { text: rest });
  };
  const mentions = useSwarmMentions(coordinates || swarmOn, task.swarm?.swarmId);
  const { recipient: replyProvider, handoff: changingAgent, choices } = replySettings(task, composer);
  const provider = providers.find((p) => p.id === replyProvider);
  const hidden = useAgents((s) => s.hiddenProviders);
  const agentOptions = providers
    .filter((p) => p.id === task.provider || (p.installed && !hidden.includes(p.id)))
    .map((p) => ({
      value: p.id,
      label: p.name,
      icon: providerLogo(p),
      verbatim: true,
      disabled: !p.installed,
    }));
  const catalog = useAgents((s) => s.modelCatalogs.get(replyProvider));
  const requestingModels = useAgents((s) => s.modelRequests.has(replyProvider));
  const model = task.config.find((o) => o.category === "model");
  const typedModels = useProject((s) => customModels(provider, s.settings));
  const catalogModel = (catalog?.config ?? provider?.config)?.find((o) => o.category === "model");
  const canRefreshModels =
    !changingAgent &&
    task.status !== "archived" &&
    (!!model || !!task.model || !!catalogModel || !!typedModels) &&
    !!provider?.installed &&
    project?.trusted !== false;
  const pickerConfig = useMemo(() => {
    if (!canRefreshModels) return task.config;
    if (!model) {
      const recovered: AgentConfigOption =
        catalogModel === undefined
          ? { ...UNREPORTED_MODEL, current: task.model }
          : { ...catalogModel, current: task.model ?? catalogModel.current };
      return [...task.config, ...withCustomModels([recovered], typedModels)];
    }
    // The agent's current catalog is what a chat can switch to. The session's own list only
    // keeps the model it runs selectable when the catalog no longer offers it.
    const offered = catalogModel?.values;
    if (!offered?.length) return [...withCustomModels(task.config, typedModels)];
    const kept = model.values.filter(
      (v) => (v.value === model.current || v.value === task.model) && !offered.some((o) => o.value === v.value),
    );
    const config = task.config.map((o) => (o === model ? { ...model, values: [...offered, ...kept] } : o));
    return [...withCustomModels(config, typedModels)];
  }, [task.config, task.model, model, model?.current, catalogModel, canRefreshModels, typedModels]);
  const config = changingAgent ? draftConfig(provider, choices) : pickerConfig;
  const handoffModel = changingAgent ? config.find((o) => o.category === "model") : undefined;
  const selectedModel = handoffModel?.current ?? null;
  const unavailableModel =
    !!handoffModel &&
    choices.some((c) => c.id === handoffModel.id && !handoffModel.values.some((v) => v.value === c.value));
  const canDiscoverRecipient =
    changingAgent && provider?.installed && task.status !== "archived" && project?.trusted !== false;
  useEffect(() => {
    if (canDiscoverRecipient) void refreshModelsForProvider(replyProvider, false, selectedModel);
  }, [canDiscoverRecipient, replyProvider, selectedModel, project?.root]);
  const [sending, setSending] = useState(false);
  const configChange = useRef<{ loadingModel: boolean } | null>(null);
  const [configuring, setConfiguring] = useState<typeof configChange.current>(null);
  const addContextRef = useRef<HTMLButtonElement>(null);
  const addAnchor: PickerAnchor = { button: addContextRef, placement: "bottom-start" };
  const [mcpOpenRequest, setMcpOpenRequest] = useState(0);
  const [skillsOpenRequest, setSkillsOpenRequest] = useState(0);
  const [memoryRequest, setMemoryRequest] = useState<{ count: number; anchor: PickerAnchor } | null>(null);
  useAutomationsSync();
  const sessionSchedules = useAutomations((s) => s.snapshot.sessionSchedules);
  const taskSchedules = useMemo(
    () => sessionSchedules.filter((sc) => sc.taskId === task.id),
    [sessionSchedules, task.id],
  );
  const rawAgentCommands = useAgentCommands(
    replyProvider,
    changingAgent ? null : task.id,
    changingAgent ? (provider?.commands ?? NO_COMMANDS) : task.commands,
  );
  const agentCommands = useMemo<AgentCommand[]>(() => {
    const builtins: AgentCommand[] = [
      ...(canStartSwarm
        ? [
            {
              name: "swarm",
              description: t("Plan a team of agents that work on this in parallel"),
              hint: SWARM_HINT,
            },
          ]
        : []),
      {
        name: "loop",
        description: t("Repeat a prompt in this session on an interval"),
        hint: "<10m|1h> <prompt>",
      },
      {
        name: "after",
        description: t("Send a prompt later after a delay"),
        hint: "<15m|2h> <prompt>",
      },
      {
        name: "automate",
        description: t("Create a persistent scheduled automation from this session"),
        hint: "<prompt>",
      },
    ];
    const existing = new Set(rawAgentCommands.map((c) => c.name));
    return [...rawAgentCommands, ...builtins.filter((b) => !existing.has(b.name))];
  }, [rawAgentCommands, canStartSwarm, t]);
  const phone = useContext(PhoneSession);
  const busy = isBusy(task.status);
  // While only subagents still work, a message starts a turn at once.
  const queues = busy && !task.turnEnded;
  const shellRunning = useAgents((s) => s.shellRunning.has(task.id));
  const queuedEdit = useAgents((s) => s.queuedEdits.get(task.id) ?? null);
  const canStop = busy || shellRunning;
  const [stopPhase, setStopPhase] = useStopPhase(task.id, canStop);
  const hasDraft =
    canSend(composer) &&
    (swarmPrompt === null ||
      swarmPrompt.trim() !== "" ||
      composer.images.length > 0 ||
      composer.files.some((f) => f.attached));
  const submitDisabled = !hasDraft || unavailableModel || sending || configuring !== null || task.status === "archived";
  const showStopButton = canStop || stopPhase === "pending" || stopPhase === "timedOut";
  const showSubmitButton = !showStopButton || hasDraft;
  // ↑ recalls this conversation's messages, newest first (excluding synthetic recovery turns).
  const history = useMemo(
    () => (entries ?? []).flatMap((e) => (e.type === "user" && !e.recovery && e.text ? [e.text] : [])).reverse(),
    [entries],
  );
  // Only a running turn of an agent that takes messages mid-turn can be steered: otherwise
  // "now" would cancel the turn, so the message waits for it instead.
  const canSteer =
    !changingAgent &&
    !swarmOn &&
    !!task.capabilities?.steer &&
    task.status === "running" &&
    (composer.images.length === 0 || !!task.capabilities.images);
  const steers = canSteer && whileRunning === "steer";
  const canAlternate = queues && !changingAgent && (whileRunning === "queue" || steers);
  const altHeld = useAlternateModifier(canAlternate && hasDraft, sendWith);
  const defaultNow = steers;
  const effectiveNow = canAlternate ? defaultNow !== altHeld : false;
  // Sending now steers whenever the agent can take the message mid-turn (the backend tries
  // that first), so the alternate action of queue mode is named after what it does.
  const submitLabel = !queues
    ? swarmOn
      ? "Start Swarm"
      : "Send"
    : effectiveNow
      ? canSteer
        ? "Steer"
        : "Send now"
      : "Queue";
  const primaryKey = sendWith === "enter" ? "↵" : isMacHost() ? "⌘↵" : "Ctrl+↵";
  const alternateKey = sendWith === "enter" ? (isMacHost() ? "⌘↵" : "Ctrl+↵") : isMacHost() ? "⌘⇧↵" : "Ctrl+Shift+↵";
  // When holding the alternate modifier, the other action is triggered by releasing back to the primary shortcut.
  const altShortcut = altHeld ? primaryKey : alternateKey;
  const submitTooltip = !queues
    ? swarmOn
      ? t("Start Swarm")
      : t("Send")
    : !canAlternate
      ? t("Queue")
      : effectiveNow
        ? canSteer
          ? tx`Steer (${altShortcut} to queue)`
          : tx`Send now (${altShortcut} to queue)`
        : canSteer
          ? tx`Queue (${altShortcut} to steer)`
          : tx`Queue (${altShortcut} to send now)`;
  const onStop = () => {
    if (stopPhase === "pending") return;
    setStopPhase("pending");
    void stopTask(task.id);
  };
  const onEditLastQueued = () => {
    const last = task.queue.at(-1);
    if (!last) return;
    void editQueued(task.id, last.id).catch(reportQueueError);
  };
  // With nothing typed, the send-now key sends the oldest waiting or queued message instead, one per press.
  const next = task.steering?.[0] ?? task.queue[0];
  const sendsQueued = canAlternate && !hasDraft && !!next && !queuedEdit;
  const send = (now: boolean) => {
    if (now && sendsQueued && next && !sending) {
      setSending(true);
      sendQueuedNow(task.id, next.id)
        .catch(reportQueueError)
        .finally(() => setSending(false));
      return;
    }
    if (!hasDraft || unavailableModel || sending || configChange.current || task.status === "archived") return;
    const rawSlashName = /^\/([a-z0-9_-]+)/i.exec(composer.text.trim())?.[1]?.toLowerCase();
    const providerOwnsSlash = !!rawSlashName && rawAgentCommands.some((c) => c.name.toLowerCase() === rawSlashName);
    const parsedSchedule =
      composer.images.length === 0 && !providerOwnsSlash ? parseScheduleSlashCommand(composer.text) : null;
    if (parsedSchedule) {
      if (parsedSchedule.kind === "automate") {
        clearQueuedEdit(task.id);
        updateComposer(task.id, emptyDraft());
        openAutomationDialog({ prefillPrompt: parsedSchedule.prompt, prefillSettings: task });
        return;
      }
      setSending(true);
      const kind =
        parsedSchedule.kind === "loop"
          ? ({ kind: "loop", intervalSecs: parsedSchedule.intervalSecs } as const)
          : ({ kind: "sendLater", runAtMs: Date.now() + parsedSchedule.delaySecs * 1000 } as const);
      void defaultAutomationsBackend
        .createSessionSchedule({
          taskId: task.id,
          prompt: scheduledPrompt(task, composer, parsedSchedule.prompt),
          kind,
        })
        .then(async () => {
          clearQueuedEdit(task.id);
          updateComposer(task.id, emptyDraft());
          await refreshAutomations();
        })
        .catch((e: unknown) =>
          notifications().notify({
            level: "error",
            title: "Couldn't schedule message",
            body: String(e),
          }),
        )
        .finally(() => setSending(false));
      return;
    }
    setSending(true);
    sendMessage(task.id, !changingAgent && now && (whileRunning !== "steer" || steers))
      .catch((e: unknown) =>
        notifications().notify({
          level: "error",
          title: "Couldn't send the message",
          body: String(e),
        }),
      )
      .finally(() => setSending(false));
  };
  const setOption = (id: string, value: string) => {
    if (changingAgent) {
      const changingModel = id === handoffModel?.id && value !== selectedModel;
      const retained = choices.filter(
        (c) => c.id !== id && !(changingModel && config.some((o) => o.id === c.id && isPerModelOption(o))),
      );
      updateComposer(task.id, { targetProvider: replyProvider, targetConfig: [...retained, { id, value }] });
      return;
    }
    const pickerModel = pickerConfig.find((o) => o.category === "model");
    const changingModel = id === pickerModel?.id;
    const loadingModel = changingModel && !model?.values.some((v) => v.value === value);
    const pendingModel = model?.current != null && model.current !== task.model;
    const change = loadingModel || (changingModel && configChange.current) || pendingModel ? { loadingModel } : null;
    if (change) {
      configChange.current = change;
      setConfiguring(change);
    }
    void setTaskConfig(task.id, id, value)
      .catch((e: unknown) =>
        notifications().notify({
          level: "error",
          title: "Couldn't change the setting",
          body: String(e),
        }),
      )
      .finally(() => {
        if (change && configChange.current === change) {
          configChange.current = null;
          setConfiguring(null);
        }
      });
  };
  const openMcp = () => setMcpOpenRequest((n) => n + 1);
  const openSkills = () => setSkillsOpenRequest((n) => n + 1);
  const showMemory = (anchor: PickerAnchor) => setMemoryRequest((prev) => ({ count: (prev?.count ?? 0) + 1, anchor }));
  const openMemory = () => showMemory(addAnchor);
  const shown = usePaneShown();
  const effortAnnouncement = useEffortFocus(
    focusRoot,
    shown && task.status !== "archived",
    changingAgent ? config : task.config,
    setOption,
  );
  const showLimits = useProject((s) => s.settings?.agents?.showUsageLimits !== false);
  const now = useNow(30_000);
  const limited =
    task.status === "limited" && !changingAgent && showLimits && (task.resetsMs == null || task.resetsMs > now);
  const hasBanners =
    limited || task.status === "archived" || isWaitingForNetwork(task) || isInterrupted(task) || !!queuedEdit;
  return (
    <div className={styles.composerArea}>
      <ActivityBar
        task={task}
        entries={entries}
        changes={changes}
        recordedChanges={recordedChanges}
        commits={commits}
        schedules={taskSchedules}
        onOpenChanges={onOpenChanges}
        onOpenSubagent={onOpenSubagent}
        sendQueuedKey={sendsQueued ? (whileRunning === "steer" ? primaryKey : alternateKey) : undefined}
      />
      {hasBanners && (
        <div className={styles.bannerStack} data-composer-banner-stack="">
          {task.status === "archived" && (
            <div className={clsx(styles.banner, styles.bannerNeutral)}>
              <span className={styles.bannerText}>
                <T>This task is archived. Unarchive it to continue the conversation.</T>
              </span>
              <IconButton
                icon="undo"
                title="Unarchive"
                onClick={() => void executeAction("agents.unarchiveTasks", [task.id])}
              />
            </div>
          )}
          {limited && (
            <LimitBanner
              now={now}
              task={task}
              name={provider?.name ?? replyProvider}
              canSwitch={agentOptions.some((o) => o.value !== task.provider && !o.disabled)}
            />
          )}
          {isWaitingForNetwork(task) && <WaitingForNetworkBanner task={task} />}
          {isInterrupted(task) && <InterruptedBanner task={task} />}
          {queuedEdit && <QueuedEditBanner taskId={task.id} hasStashed={!!queuedEdit.stashed} />}
        </div>
      )}
      <Composer
        id={task.id}
        optimization={
          !task.remote &&
          !queuedEdit &&
          project?.trusted !== false &&
          provider?.installed &&
          !unavailableModel &&
          !configuring &&
          !sending
            ? { provider: replyProvider, config }
            : undefined
        }
        mentions={mentions}
        focusRequest={focusRequest}
        placeholder={
          queuedEdit
            ? "Edit queued message"
            : !queues
              ? "Reply to the agent"
              : steers
                ? "Send into the agent's turn"
                : phone
                  ? "Queue a message…"
                  : whileRunning === "steer"
                    ? "Queue a message for when the agent is done"
                    : canSteer
                      ? t`Queue a message for when the agent is done (${alternateKey} sends it into the turn)`
                      : t`Queue a message for when the agent is done (${alternateKey} sends it now)`
        }
        root={task.cwd}
        projectRoot={task.projectRoot ?? project?.root ?? task.cwd}
        capabilities={task.capabilities}
        commands={agentCommands}
        history={history}
        config={changingAgent ? config : task.config}
        onConfig={setOption}
        onSubmit={send}
        onEditLastQueued={task.queue.length > 0 ? onEditLastQueued : undefined}
        addContextRef={addContextRef}
        onOpenMcp={openMcp}
        onOpenSkills={openSkills}
        onOpenMemory={openMemory}
        suggestions={!busy && !queuedEdit && task.status !== "archived" ? task.promptSuggestions : undefined}
        disabled={task.status === "archived"}
        addMenu={[
          ...(showSwarmOption
            ? [
                {
                  id: "swarm",
                  label: "Swarm",
                  icon: "swarm" as const,
                  checked: swarmOn,
                  disabled: task.status === "archived" || (!swarmAvailable && !swarmOn),
                  run: () => setSwarm(!swarmOn),
                },
                { kind: "separator" as const },
              ]
            : []),
          { id: "mcp", label: "MCP Servers…", icon: "plugin", disabled: task.status === "archived", run: openMcp },
          { id: "skills", label: "Skills…", icon: "skills", disabled: task.status === "archived", run: openSkills },
          { id: "memory", label: "Memory…", icon: "memory", disabled: task.status === "archived", run: openMemory },
          { kind: "separator" },
          {
            id: "schedule",
            label: "Schedule or Loop Message",
            icon: "clock",
            disabled: task.status === "archived",
            submenu: scheduleMenuItems(task, composer),
          },
        ]}
        toolbar={
          <>
            <ComposerConfigPickers
              agentName={provider?.name ?? replyProvider}
              agentPicker={(phone) => {
                const picker = agentOptions.length > 1 && (
                  <Select
                    variant="ghost"
                    aria-label={swarmOn ? t("Coordinator") : "Choose Agent for Next Message"}
                    aria-description={provider?.name ?? replyProvider}
                    title={
                      swarmOn
                        ? `${t("Coordinator")}: ${provider?.name ?? replyProvider}`
                        : (provider?.name ?? replyProvider)
                    }
                    value={replyProvider}
                    options={agentOptions}
                    disabled={task.status === "archived" || sending}
                    renderValue={(option) =>
                      phone ? (
                        (option?.label ?? replyProvider)
                      ) : (
                        <Icon name={option?.icon ?? agentIcon(replyProvider, providers)} size={14} />
                      )
                    }
                    onChange={(id) => void executeAction("agents.chooseReplyAgent", { task: task.id, provider: id })}
                  />
                );
                if (phone) return picker;
                return (
                  <>
                    {showSwarmOption && <SwarmToggle on={swarmOn} available={swarmAvailable} onChange={setSwarm} />}
                    {picker}
                  </>
                );
              }}
              extraControls={(phone) => (
                <>
                  <HermesProfilePicker phone={phone} provider={replyProvider} />
                  {showSwarmOption && phone && (
                    <SwarmToggle phone on={swarmOn} available={swarmAvailable} onChange={setSwarm} />
                  )}
                </>
              )}
              config={config}
              provider={replyProvider}
              onChange={setOption}
              modelRefresh={
                changingAgent && provider?.installed
                  ? {
                      draft: true,
                      refreshing: requestingModels || !!catalog?.refreshing,
                      loadingSettings:
                        !!selectedModel &&
                        !(catalog ?? provider).thoughtLevels?.[selectedModel] &&
                        (requestingModels || !!catalog?.refreshing),
                      retryAtMs: catalog?.retryAtMs ?? null,
                      error: requestingModels ? null : (catalog?.error ?? null),
                      onRefresh: () => void refreshModelsForProvider(replyProvider, true, selectedModel),
                    }
                  : canRefreshModels
                    ? {
                        refreshing: requestingModels || (catalog?.refreshing ?? false),
                        loadingSettings: configuring?.loadingModel,
                        retryAtMs: catalog?.retryAtMs ?? null,
                        error: requestingModels ? null : (catalog?.error ?? null),
                        onOpen: () => void refreshTaskModels(task.id, false),
                        onRefresh: () => void executeAction("agents.refreshModels", task.id),
                      }
                    : undefined
              }
            />
            <McpPicker
              swarm={!!task.swarm || swarmOn}
              provider={task.provider}
              overrides={task.mcpOverrides}
              usageByServer={entryUsage.mcpByServer}
              disabled={task.status === "archived"}
              busy={busy}
              openRequest={mcpOpenRequest}
              externalAnchor={addAnchor}
              onChange={(next) =>
                void setTaskMcpOverrides(task.id, next).catch((e: unknown) =>
                  notifications().notify({
                    level: "error",
                    title: "Couldn't change the setting",
                    body: String(e),
                  }),
                )
              }
            />
            <SkillsPicker
              provider={task.provider}
              overrides={task.skillOverrides}
              usageBySkill={entryUsage.skillsByName}
              disabled={task.status === "archived"}
              busy={busy}
              openRequest={skillsOpenRequest}
              externalAnchor={addAnchor}
              onChange={(next) =>
                void setTaskSkillOverrides(task.id, next).catch((e: unknown) =>
                  notifications().notify({
                    level: "error",
                    title: "Couldn't change the setting",
                    body: String(e),
                  }),
                )
              }
            />
            <MemoryPicker
              provider={task.provider}
              overrides={task.memoryOverrides}
              usageByPath={entryUsage.memoryPaths}
              disabled={task.status === "archived"}
              busy={busy}
              openRequest={memoryRequest?.count ?? 0}
              externalAnchor={memoryRequest?.anchor ?? addAnchor}
              onChange={(next) =>
                void setTaskMemoryOverrides(task.id, next).catch((e: unknown) =>
                  notifications().notify({
                    level: "error",
                    title: "Couldn't change the setting",
                    body: String(e),
                  }),
                )
              }
            />
          </>
        }
        actions={
          <>
            <SubagentListButton task={task} onOpen={onOpenSubagent} />
            <ComposerContextMeter
              now={now}
              provider={replyProvider}
              task={task}
              onOpenMemory={
                task.status === "archived" ? undefined : (button) => showMemory({ button, placement: "bottom-end" })
              }
              onOpenUsageFacet={onOpenUsageFacet}
            />
            {showSubmitButton &&
              (phone && submitLabel === "Queue" ? (
                <Button variant="ghost" disabled={submitDisabled} onClick={() => send(false)}>
                  Queue
                </Button>
              ) : (
                <SubmitButton
                  label={submitLabel}
                  tooltip={submitTooltip}
                  pending={sending}
                  variant={submitLabel === "Queue" ? "ghost" : "primary"}
                  disabled={submitDisabled}
                  onClick={() => {
                    if (stopPhase === "landed") return;
                    send(effectiveNow);
                  }}
                />
              ))}
            {showStopButton && (
              <SubmitButton
                label={stopPhase === "pending" ? "Stopping…" : phone ? "Stop This Turn" : "Stop"}
                pending={stopPhase === "pending"}
                variant="secondary"
                disabled={stopPhase === "pending"}
                onClick={onStop}
              />
            )}
          </>
        }
        footer={<ClaudeStatusline task={task} />}
      />
      <span className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
        {effortAnnouncement ? tx("Effort: {level}").replace("{level}", effortAnnouncement) : ""}
      </span>
    </div>
  );
}

/** Messages waiting for the turn to end: send now, edit, or drop. */
const BACKGROUND_ICON: Record<string, IconName> = {
  local_bash: "terminal",
  monitor: "eye",
};

/** What the agent runs in the background; its subagents show as chips of their own. */
function BackgroundTasks({
  task,
  listed,
  open,
  setOpen,
}: {
  task: AgentTask;
  /** The running ones, and the one whose output is open when it ended. */
  listed: AgentBackgroundTask[];
  open: AgentBackgroundTask | null;
  setOpen: (background: AgentBackgroundTask | null) => void;
}) {
  const tx = useTx();
  const [expanded, setExpanded] = useState(false);
  const isRunning = (id: string) => (task.background ?? []).some((background) => background.id === id);
  const grouped = listed.length > 1;
  const fail = (e: unknown) =>
    notifications().notify({
      level: "error",
      title: "Couldn't stop the background task",
      body: String(e),
    });
  const rows =
    (!grouped || expanded) &&
    listed.map((background) => {
      const ended = !isRunning(background.id);
      const opened = open?.id === background.id;
      const text = (
        <>
          <Icon name={BACKGROUND_ICON[background.kind] ?? "clock"} size={12} className={styles.muted} />
          <span className={styles.backgroundText} title={background.description}>
            {background.description || background.kind}
          </span>
        </>
      );
      return (
        <Fragment key={background.id}>
          <div className={styles.backgroundTask}>
            {background.hasOutput ? (
              <button
                type="button"
                className={styles.backgroundToggle}
                aria-expanded={opened}
                onClick={() => {
                  setOpen(opened ? null : background);
                  // Another task that starts would otherwise fold the list over the output.
                  setExpanded(true);
                }}
              >
                <Icon
                  name="chevron-right"
                  size={11}
                  className={clsx(styles.activityChevron, opened && styles.activityChevronOpen)}
                />
                {text}
              </button>
            ) : (
              text
            )}
            {ended ? <T>Finished</T> : background.startedMs != null && <Elapsed since={background.startedMs} />}
            {!ended && task.capabilities?.backgroundTasks && (
              <IconButton
                icon="stop"
                title="Stop"
                size="small"
                onClick={() => void stopBackgroundTask(task.id, background.id).catch(fail)}
              />
            )}
          </div>
          {opened && <BackgroundOutput key={background.id} task={task.id} id={background.id} running={!ended} />}
        </Fragment>
      );
    });
  if (!grouped)
    return (
      <div className={styles.backgroundList} aria-label={tx("Running in the background")}>
        {rows}
      </div>
    );

  const label = tx("Background tasks · {count} running").replace(
    "{count}",
    String(listed.filter((b) => isRunning(b.id)).length),
  );
  return (
    <div className={styles.background}>
      <div className={styles.activityStrip}>
        <button
          type="button"
          className={styles.activityChip}
          aria-expanded={expanded}
          title={label}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon
            name="chevron-right"
            size={11}
            className={clsx(styles.activityChevron, expanded && styles.activityChevronOpen)}
          />
          <Icon name="terminal" size={12} />
          <span className={styles.activityChipText}>{label}</span>
        </button>
      </div>
      {expanded && <div className={styles.activityDrawer}>{rows}</div>}
    </div>
  );
}

function Queue({ task, sendKey }: { task: AgentTask; sendKey?: string }) {
  const project = useProject((s) => s.project);
  const roots = {
    root: task.cwd,
    projectRoot: task.projectRoot ?? project?.root ?? task.cwd,
    members: project?.workspace?.projects,
  };
  const waiting = task.steering ?? [];
  let currentProvider = task.provider;
  const rows = [...waiting, ...task.queue].map((q, i) => {
    const target = q.prompt.targetProvider;
    const showTarget = !!target && target !== currentProvider;
    if (target) currentProvider = target;
    return { q, i, showTarget };
  });
  return (
    <div className={styles.queue} aria-label={tx("Queued messages")}>
      {rows.map(({ q, i, showTarget }) => (
        <QueueRow
          key={q.id}
          task={task.id}
          item={q}
          text={queuedPromptText(q.prompt, roots)}
          sendKey={i === 0 ? sendKey : undefined}
          waiting={i < waiting.length}
          showTarget={showTarget}
        />
      ))}
    </div>
  );
}

function QueuedEditBanner({ taskId, hasStashed }: { taskId: string; hasStashed: boolean }) {
  const [pending, setPending] = useState(false);
  return (
    <div className={styles.queuedEditBanner} role="status">
      <Icon name="edit" size={12} className={styles.muted} />
      <span className={styles.queuedEditLabel}>
        <T>Editing queued message</T>
        {hasStashed && (
          <span className={styles.queuedEditHint}>
            {" · "}
            <T>Draft preserved</T>
          </span>
        )}
      </span>
      <Button
        size="small"
        variant="ghost"
        disabled={pending}
        onClick={() => {
          setPending(true);
          void cancelQueuedEdit(taskId)
            .catch((e: unknown) =>
              notifications().notify({ level: "error", title: "Couldn't restore the queued message", body: String(e) }),
            )
            .finally(() => setPending(false));
        }}
      >
        <T>Cancel</T>
      </Button>
    </div>
  );
}

/** Reports a failed queue action. The backend already published the current queue when it found the item gone. */
function reportQueueError(e: unknown) {
  if (!isErrorKind(e, "outOfSync"))
    notifications().notify({ level: "error", title: "Couldn't update the queue", body: String(e) });
}

function QueueRow({
  task,
  item,
  text,
  sendKey,
  waiting,
  showTarget,
}: {
  task: string;
  item: AgentQueued;
  text: string;
  sendKey?: string;
  waiting: boolean;
  showTarget: boolean;
}) {
  const t = useTx();
  const [pending, setPending] = useState(false);
  const phone = useContext(PhoneSession);
  const target = useAgents((s) =>
    showTarget
      ? (s.providers.find((p) => p.id === item.prompt.targetProvider)?.name ?? item.prompt.targetProvider)
      : null,
  );
  const prefix = [target, item.prompt.swarm ? t("Swarm") : null].filter(Boolean).join(" · ");
  const waitingLabel = t("Waiting for the agent to pick it up");
  async function run(action: (task: string, queued: string) => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    try {
      await action(task, item.id);
    } catch (e) {
      reportQueueError(e);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className={styles.queued}>
      {waiting ? (
        <span className={styles.queuedIcon} {...tooltipAttrs(waitingLabel, undefined, true)}>
          <Icon name="clock" size={12} className={styles.muted} label={waitingLabel} />
        </span>
      ) : (
        <Icon name={phone ? "clock" : "pause"} size={12} className={clsx(styles.muted, styles.queuedIcon)} />
      )}
      {phone && !waiting && (
        <small className={styles.muted}>
          <T>Queued</T>
        </small>
      )}
      <span className={styles.queuedText} title={text || undefined}>
        {prefix && <span className={styles.queuedPrefix}>{text ? `${prefix} · ` : prefix}</span>}
        {text || (!prefix && <T>Queued</T>)}
      </span>
      {phone ? (
        <WorkspaceActions
          icon="more"
          disabled={pending}
          title={tx("Queued message options")}
          items={[
            { label: "Send now", icon: "arrow-up", run: () => void run(sendQueuedNow) },
            ...(waiting
              ? []
              : [
                  { label: "Edit", icon: "edit", run: () => void run(editQueued) },
                  { label: "Remove", icon: "close", run: () => void run(removeQueued) },
                ]),
          ]}
        />
      ) : (
        <span className={styles.queuedActions}>
          <IconButton
            size="small"
            icon="arrow-up"
            title="Send now"
            shortcut={sendKey}
            disabled={pending}
            onClick={() => void run(sendQueuedNow)}
          />
          {!waiting && (
            <>
              <IconButton
                size="small"
                icon="edit"
                title="Edit"
                disabled={pending}
                onClick={() => void run(editQueued)}
              />
              <IconButton
                size="small"
                icon="close"
                title="Remove"
                disabled={pending}
                onClick={() => void run(removeQueued)}
              />
            </>
          )}
        </span>
      )}
    </div>
  );
}

/**
 * Opens the task's subagent list above the input: every subagent it started, including the ones
 * that already finished, which the running-only strip in the stream no longer shows. Reads
 * `task.subagents`, so it lists them before the conversation has loaded. Nothing to show, no button.
 */
function SubagentListButton({ task, onOpen }: { task: AgentTask; onOpen: (id: string) => void }) {
  const tx = useTx();
  // A ref, so the menu stays anchored while the button re-renders under it.
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const subs = task.subagents ?? [];
  if (!subs.length) return null;
  return (
    <>
      <IconButton
        ref={anchor}
        size="small"
        icon="toolwindow-hierarchy"
        title={tx("Subagents")}
        aria-label={tx("Subagents")}
        aria-haspopup="menu"
        pressed={open}
        onClick={() => setOpen((o) => !o)}
      />
      {open && (
        <Menu
          open
          anchor={anchor}
          placement="top-start"
          title={tx("Subagents")}
          onClose={() => setOpen(false)}
          items={subs.map((sub) => ({
            label: subagentSummaryTitle(sub),
            icon: "toolwindow-hierarchy",
            hint: tx(subagentStatusLabel(sub.status)),
            run: () => {
              setOpen(false);
              onOpen(sub.id);
            },
          }))}
        />
      )}
    </>
  );
}

/**
 * Compact context-window meter tucked into the composer's right rail; clicking it opens
 * the unified Session Info popover with cost, context breakdown, turn tokens and limits.
 */
function ComposerContextMeter({
  now,
  provider,
  task,
  onOpenMemory,
  onOpenUsageFacet,
}: {
  task: AgentTask;
  now: number;
  provider: string;
  onOpenMemory?: (button: RefObject<HTMLButtonElement | null>) => void;
  onOpenUsageFacet?: (facet: ObservabilityFacet) => void;
}) {
  const show = useProject((s) => s.settings?.agents);
  const busy = isBusy(task.status);
  const usage = show?.showContextUsage !== false ? task.usage : null;
  const scopedKey = limitKey(provider, task.id, task.model);
  const key = useAgents((s) => (s.limits.has(scopedKey) ? scopedKey : provider));
  const reported = useAgents((s) => s.limits.get(key));
  const canRead =
    show?.showUsageLimits !== false &&
    provider === task.provider &&
    task.capabilities?.usageLimits === true &&
    task.status !== "archived";
  const limits = show?.showUsageLimits !== false ? (reported ?? []) : [];
  const cost = show?.showCost === true ? (task.usage?.cost ?? null) : null;
  const turnTokens = show?.showContextUsage !== false && !busy ? (task.stats?.tokens ?? null) : null;

  if (!usage && !canRead && limits.length === 0 && !cost && !turnTokens) return null;

  return (
    <span className={styles.meters} data-composer-meters="" data-has-limits={limits.length || canRead ? "" : undefined}>
      <ContextMeter
        key={task.id}
        task={task}
        usage={usage}
        limits={limits}
        reportKey={limits.length || canRead ? key : undefined}
        refreshLimits={canRead || (limits.length > 0 && provider === task.provider && task.status !== "archived")}
        cost={cost}
        turnTokens={turnTokens}
        now={now}
        onOpenMemory={onOpenMemory}
        onOpenUsageFacet={onOpenUsageFacet}
      />
    </span>
  );
}

function LimitBanner({
  task,
  now,
  name,
  canSwitch,
}: {
  task: AgentTask;
  now: number;
  name: string;
  canSwitch: boolean;
}) {
  const tx = useTx();
  return (
    <div className={styles.banner} role="status">
      <Icon name="clock" size={14} className={styles.bannerIcon} />
      <span className={styles.bannerText}>
        {tx`${name} usage limit reached.`} {task.resetsMs != null && tx`Resets in ${untilReset(task.resetsMs - now)}`}
      </span>
      {canSwitch && (
        <Button
          variant="ghost"
          size="small"
          onClick={() => void executeAction("agents.chooseReplyAgent", { task: task.id })}
        >
          <T>Switch agent</T>
        </Button>
      )}
    </div>
  );
}

function scheduledPrompt(task: AgentTask, composer: ComposerDraft, text: string) {
  return { targetProvider: task.provider, ...promptOf(task.id, { ...composer, text, swarm: undefined }) };
}

function scheduleMenuItems(task: AgentTask, composer: ComposerDraft): MenuItem[] {
  const draftText = composer.text;
  const hasDraft = !!draftText.trim();

  const scheduleDelayed = async (delaySecs: number) => {
    const text = draftText.trim();
    if (!text) return;
    try {
      await defaultAutomationsBackend.createSessionSchedule({
        taskId: task.id,
        prompt: scheduledPrompt(task, composer, text),
        kind: { kind: "sendLater", runAtMs: Date.now() + delaySecs * 1000 },
      });
      updateComposer(task.id, emptyDraft());
      await refreshAutomations();
    } catch (e: unknown) {
      notifications().notify({
        level: "error",
        title: "Couldn't schedule message",
        body: String(e),
      });
    }
  };

  const scheduleLoop = async (intervalSecs: number) => {
    const text = draftText.trim();
    if (!text) return;
    try {
      await defaultAutomationsBackend.createSessionSchedule({
        taskId: task.id,
        prompt: scheduledPrompt(task, composer, text),
        kind: { kind: "loop", intervalSecs },
      });
      updateComposer(task.id, emptyDraft());
      await refreshAutomations();
    } catch (e: unknown) {
      notifications().notify({
        level: "error",
        title: "Couldn't schedule message",
        body: String(e),
      });
    }
  };

  return [
    {
      kind: "item",
      id: "later-15m",
      label: "Send in 15 minutes",
      icon: "clock",
      disabled: !hasDraft,
      run: () => void scheduleDelayed(15 * 60),
    },
    {
      kind: "item",
      id: "later-1h",
      label: "Send in 1 hour",
      icon: "clock",
      disabled: !hasDraft,
      run: () => void scheduleDelayed(60 * 60),
    },
    {
      kind: "item",
      id: "later-tomorrow",
      label: "Send tomorrow at 09:00",
      icon: "clock",
      disabled: !hasDraft,
      run: () => {
        const next = new Date();
        next.setDate(next.getDate() + 1);
        next.setHours(9, 0, 0, 0);
        const delaySecs = Math.max(10, Math.round((next.getTime() - Date.now()) / 1000));
        void scheduleDelayed(delaySecs);
      },
    },
    { kind: "separator" },
    {
      kind: "item",
      id: "loop-10m",
      label: "Loop every 10 minutes (/loop 10m)",
      icon: "refresh",
      disabled: !hasDraft,
      run: () => void scheduleLoop(10 * 60),
    },
    {
      kind: "item",
      id: "loop-1h",
      label: "Loop every 1 hour (/loop 1h)",
      icon: "refresh",
      disabled: !hasDraft,
      run: () => void scheduleLoop(60 * 60),
    },
    { kind: "separator" },
    {
      kind: "item",
      id: "save-automation",
      label: "Save as Persistent Automation…",
      icon: "plus",
      run: () => {
        const prefill = draftText.trim();
        if (prefill) updateComposer(task.id, emptyDraft());
        openAutomationDialog({ prefillPrompt: prefill, prefillSettings: task });
      },
    },
  ];
}

function SessionScheduleStrip({ schedules }: { schedules: readonly SessionSchedule[] }) {
  return (
    <div className={autoStyles.sessionSchedules} data-testid="session-schedule-strip">
      {schedules.map((sc) => (
        <div key={sc.id} className={autoStyles.sessionScheduleRow} data-testid={`session-schedule-${sc.id}`}>
          <div className={autoStyles.sessionScheduleInfo}>
            <Icon name={sc.kind.kind === "loop" ? "refresh" : "clock"} size={12} />
            <strong>
              {sc.kind.kind === "loop" ? (
                <>
                  <T>Every</T> {formatLoopInterval(sc.kind.intervalSecs)}
                </>
              ) : (
                <>
                  <T>Send at</T> {formatShortTimestamp(sc.kind.runAtMs)}
                </>
              )}
            </strong>
            {sc.paused && (
              <span className={autoStyles.tag} title={sc.pausedReason ?? undefined}>
                <T>Paused</T>
              </span>
            )}
            <span className={autoStyles.sessionSchedulePrompt} title={sc.prompt.text}>
              {sc.prompt.text}
            </span>
            {sc.pausedReason && (
              <span className={autoStyles.fieldHint} style={{ color: "var(--warning)" }}>
                {sc.pausedReason}
              </span>
            )}
          </div>
          <div className={autoStyles.rowActions}>
            <IconButton
              icon="arrow-up"
              size="small"
              title="Send Now"
              onClick={() =>
                void defaultAutomationsBackend
                  .runSessionScheduleNow(sc.id)
                  .then(() => refreshAutomations())
                  .catch((e: unknown) =>
                    notifications().notify({
                      level: "error",
                      title: "Couldn't schedule message",
                      body: String(e),
                    }),
                  )
              }
            />
            <IconButton
              icon={sc.paused ? "resume" : "pause"}
              size="small"
              title={sc.paused ? "Resume" : "Pause"}
              onClick={() =>
                void defaultAutomationsBackend
                  .setSessionSchedulePaused(sc.id, !sc.paused)
                  .then(() => refreshAutomations())
                  .catch((e: unknown) =>
                    notifications().notify({
                      level: "error",
                      title: "Couldn't schedule message",
                      body: String(e),
                    }),
                  )
              }
            />
            <IconButton
              icon="close"
              size="small"
              title="Cancel Schedule"
              onClick={() =>
                void defaultAutomationsBackend
                  .deleteSessionSchedule(sc.id)
                  .then(() => refreshAutomations())
                  .catch((e: unknown) =>
                    notifications().notify({
                      level: "error",
                      title: "Couldn't schedule message",
                      body: String(e),
                    }),
                  )
              }
            />
          </div>
        </div>
      ))}
    </div>
  );
}
