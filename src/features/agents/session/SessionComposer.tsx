import type {
  AgentChange,
  AgentCommand,
  AgentCommit,
  AgentConfigOption,
  AgentEntry,
  AgentQueued,
  AgentTask,
  SessionSchedule_Serialize as SessionSchedule,
} from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx, useTx } from "@/platform/i18n";
import { isErrorKind } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  Button,
  Icon,
  IconButton,
  Select,
  T,
  showContextMenu,
  type IconName,
  type MenuItem,
  type SelectOption,
} from "@/ui";
import { notifications, useEditorShown } from "@/workbench/contributions";
import clsx from "clsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Composer } from "../Composer";
import { ConfigPickers } from "../ConfigPickers";
import { HermesProfilePicker } from "../HermesProfilePicker";
import { McpPicker } from "../McpPicker";
import { MemoryPicker } from "../MemoryPicker";
import { SkillsPicker } from "../SkillsPicker";
import styles from "../Session.module.css";
import autoStyles from "../Automations.module.css";
import { SessionAssets } from "../SessionAssets";
import { SubmitButton } from "../SubmitButton";
import { useAgentSettings } from "../agentSettings";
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
import { canSend, emptyDraft, retryParts } from "../composerModel";
import { formatDuration } from "../conversation";
import { useEffortFocus } from "../effortFocus";
import { age, interruptionBannerText, isBusy, isInterrupted, isWaitingForNetwork } from "../model";
import { asksInCard, type PermissionEntry } from "../permission";
import {
  dismissInterruptedTask,
  stopTask,
  editQueued,
  refreshTaskModels,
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
import { PermissionLine } from "./QuestionForm";
import { SessionStatus } from "./SessionStatus";
import { Elapsed } from "./WorkingRow";
import { useNow } from "./shared";
import { WorkingSubagents } from "./toolEntries";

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
 * What needs the user or tells where the agent is, above the composer: an approval it
 * waits for (answered with 1, 2, 3… when the focus isn't in a text field), the plan,
 * then what runs and what is queued, and a line saying what it does now.
 */
function Tray({ task, entries, children }: { task: AgentTask; entries: AgentEntry[] | null; children: ReactNode }) {
  const tx = useTx();
  const pending = entries?.find((e): e is PermissionEntry => e.type === "permission" && !e.chosen && !asksInCard(e));
  const plan = entries?.findLast((e): e is Extract<AgentEntry, { type: "plan" }> => e.type === "plan");
  const [planOpen, setPlanOpen] = useState(false);
  const done = plan?.items.filter((i) => i.status === "completed").length ?? 0;
  const planShown = plan && plan.items.length > 0 && done < plan.items.length;
  return (
    <div className={styles.tray}>
      {pending && <PendingPermission task={task} entry={pending} />}
      {planShown && (
        <div className={styles.trayStrip}>
          <button
            type="button"
            className={styles.trayChip}
            aria-expanded={planOpen}
            onClick={() => setPlanOpen(!planOpen)}
          >
            <Icon name="todo" size={13} />
            {tx`Plan ${done}/${plan.items.length}`}
          </button>
        </div>
      )}
      {planShown && planOpen && (
        <div className={styles.trayPlan}>
          {plan.items.map((item, i) => (
            <div
              // oxlint-disable-next-line react/no-array-index-key -- plan items can repeat; position is the identity
              key={i}
              className={clsx(
                styles.planItem,
                item.status === "completed" && styles.planDone,
                item.status === "in_progress" && styles.planCurrent,
              )}
            >
              <Icon
                name={item.status === "completed" ? "check" : item.status === "in_progress" ? "run" : "minus"}
                size={12}
              />
              {item.content}
            </div>
          ))}
        </div>
      )}
      {children}
    </div>
  );
}

/** The approval the agent waits for, with its answers on 1, 2, 3… */
function PendingPermission({ task, entry }: { task: AgentTask; entry: PermissionEntry }) {
  const ref = useRef<HTMLDivElement>(null);
  const shown = useEditorShown();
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
  head,
  changes,
  commits,
  onOpenChanges,
  onOpenSubagent,
}: {
  task: AgentTask;
  focusRequest: number;
  focusRoot: RefObject<HTMLDivElement | null>;
  entries: AgentEntry[] | null;
  head: string | null;
  changes: AgentChange[] | null;
  commits: readonly AgentCommit[];
  onOpenChanges: () => void;
  onOpenSubagent: (id: string) => void;
}) {
  const { sendWith, whileRunning } = useAgentSettings();
  const project = useProject((s) => s.project);
  const composer = useAgents((s) => s.composers.get(task.id)) ?? emptyDraft();
  const provider = useAgents((s) => s.providers.find((p) => p.id === task.provider));
  const catalog = useAgents((s) => s.modelCatalogs.get(task.provider));
  const requestingModels = useAgents((s) => s.modelRequests.has(task.provider));
  const model = task.config.find((o) => o.category === "model");
  const catalogModel = (catalog?.config ?? provider?.config)?.find((o) => o.category === "model");
  const canRefreshModels =
    task.status !== "archived" &&
    (!!model || !!task.model || !!catalogModel) &&
    !!provider?.installed &&
    project?.trusted !== false;
  const pickerConfig = useMemo(() => {
    if (!canRefreshModels) return task.config;
    if (!model) {
      const recovered: AgentConfigOption =
        catalogModel === undefined
          ? {
              id: "model",
              name: "Model",
              description: null,
              category: "model",
              current: task.model,
              values: [],
              via: "option",
            }
          : { ...catalogModel, current: task.model ?? catalogModel.current };
      return [...task.config, recovered];
    }
    // The agent's current catalog is what a chat can switch to. The session's own list only
    // keeps the model it runs selectable when the catalog no longer offers it.
    const offered = catalogModel?.values;
    if (!offered?.length) return task.config;
    const kept = model.values.filter(
      (v) => (v.value === model.current || v.value === task.model) && !offered.some((o) => o.value === v.value),
    );
    return task.config.map((o) => (o === model ? { ...model, values: [...offered, ...kept] } : o));
  }, [task.config, task.model, model, model?.current, catalogModel, canRefreshModels]);
  const [sending, setSending] = useState(false);
  const configChange = useRef<{ loadingModel: boolean } | null>(null);
  const [configuring, setConfiguring] = useState<typeof configChange.current>(null);
  const [mcpOpenRequest, setMcpOpenRequest] = useState(0);
  const [skillsOpenRequest, setSkillsOpenRequest] = useState(0);
  const [memoryOpenRequest, setMemoryOpenRequest] = useState(0);
  const [assetFocus, setAssetFocus] = useState(0);
  useAutomationsSync();
  const sessionSchedules = useAutomations((s) => s.snapshot.sessionSchedules);
  const taskSchedules = useMemo(
    () => sessionSchedules.filter((sc) => sc.taskId === task.id),
    [sessionSchedules, task.id],
  );
  const rawAgentCommands = useAgentCommands(task.provider, task.id, task.commands);
  const agentCommands = useMemo<AgentCommand[]>(() => {
    const builtins: AgentCommand[] = [
      {
        name: "loop",
        description: tx("Repeat a prompt in this session on an interval"),
        hint: "<10m|1h> <prompt>",
      },
      {
        name: "after",
        description: tx("Send a prompt later after a delay"),
        hint: "<15m|2h> <prompt>",
      },
      {
        name: "automate",
        description: tx("Create a persistent scheduled automation from this session"),
        hint: "<prompt>",
      },
    ];
    const existing = new Set(rawAgentCommands.map((c) => c.name));
    return [...rawAgentCommands, ...builtins.filter((b) => !existing.has(b.name))];
  }, [rawAgentCommands]);
  const busy = isBusy(task.status);
  const shellRunning = useAgents((s) => s.shellRunning.has(task.id));
  const canStop = busy || shellRunning;
  const submitDisabled = !canSend(composer) || sending || configuring !== null || task.status === "archived";
  const showStop = canStop && submitDisabled;
  // ↑ recalls this conversation's messages, newest first (excluding synthetic recovery turns).
  const history = useMemo(
    () => (entries ?? []).flatMap((e) => (e.type === "user" && !e.recovery && e.text ? [e.text] : [])).reverse(),
    [entries],
  );
  // Only a running turn of an agent that takes messages mid-turn can be steered: otherwise
  // "now" would cancel the turn, so the message waits for it instead.
  const steers =
    whileRunning === "steer" &&
    !!task.capabilities?.steer &&
    task.status === "running" &&
    (composer.images.length === 0 || !!task.capabilities.images);
  const send = (now: boolean) => {
    if (!canSend(composer) || sending || configChange.current || task.status === "archived") return;
    const rawSlashName = /^\/([a-z0-9_-]+)/i.exec(composer.text.trim())?.[1]?.toLowerCase();
    const providerOwnsSlash = !!rawSlashName && rawAgentCommands.some((c) => c.name.toLowerCase() === rawSlashName);
    const parsedSchedule =
      composer.images.length === 0 && !providerOwnsSlash ? parseScheduleSlashCommand(composer.text) : null;
    if (parsedSchedule) {
      if (parsedSchedule.kind === "automate") {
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
          prompt: { text: parsedSchedule.prompt, files: [], images: [] },
          kind,
        })
        .then(async () => {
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
    sendMessage(task.id, now && (whileRunning !== "steer" || steers))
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
  const openMemory = () => setMemoryOpenRequest((n) => n + 1);
  const shown = useEditorShown();
  const effortAnnouncement = useEffortFocus(focusRoot, shown && task.status !== "archived", task.config, setOption);
  return (
    <div className={styles.composerArea}>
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
      {isInterrupted(task) && <InterruptedBanner task={task} />}
      {isWaitingForNetwork(task) && <WaitingForNetworkBanner task={task} />}
      <Tray task={task} entries={entries}>
        <WorkingSubagents entries={entries} onOpen={onOpenSubagent} />
        <BackgroundTasks task={task} />
        {task.queue.length > 0 && <Queue task={task} />}
      </Tray>
      <SessionAssets task={task} entries={entries} head={head} onFocusComposer={() => setAssetFocus((n) => n + 1)} />
      {taskSchedules.length > 0 && <SessionScheduleStrip schedules={taskSchedules} />}
      <Composer
        id={task.id}
        focusRequest={focusRequest + assetFocus}
        placeholder={
          !busy
            ? "Reply to the agent"
            : steers
              ? "Send into the agent's turn"
              : whileRunning === "steer"
                ? "Queue a message for when the agent is done"
                : sendWith === "enter"
                  ? "Queue a message for when the agent is done (⌘↵ sends it now)"
                  : "Queue a message for when the agent is done (⌘⇧↵ sends it now)"
        }
        root={task.cwd}
        projectRoot={task.projectRoot ?? project?.root ?? task.cwd}
        commands={agentCommands}
        history={history}
        config={task.config}
        onConfig={setOption}
        onSubmit={send}
        onOpenMcp={openMcp}
        onOpenSkills={openSkills}
        onOpenMemory={openMemory}
        disabled={task.status === "archived"}
        addMenu={[
          { id: "mcp", label: "MCP Servers…", icon: "plugin", disabled: task.status === "archived", run: openMcp },
          { id: "skills", label: "Skills…", icon: "skills", disabled: task.status === "archived", run: openSkills },
          { id: "memory", label: "Memory…", icon: "history", disabled: task.status === "archived", run: openMemory },
        ]}
        toolbar={
          <>
            <HermesProfilePicker provider={task.provider} />
            <ConfigPickers
              config={pickerConfig}
              onChange={setOption}
              modelRefresh={
                canRefreshModels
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
              provider={task.provider}
              overrides={task.mcpOverrides}
              disabled={task.status === "archived"}
              busy={busy}
              openRequest={mcpOpenRequest}
              hideTrigger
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
              disabled={task.status === "archived"}
              busy={busy}
              openRequest={skillsOpenRequest}
              hideTrigger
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
              disabled={task.status === "archived"}
              busy={busy}
              openRequest={memoryOpenRequest}
              hideTrigger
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
            <ScheduleSendButton
              task={task}
              draftText={composer.text}
              stopInMenu={canStop && !showStop}
              disabled={task.status === "archived"}
            />
            <SubmitButton
              label={showStop ? "Stop" : busy ? "Queue" : "Send"}
              pending={!showStop && sending}
              variant={canStop ? "secondary" : "primary"}
              disabled={!showStop && submitDisabled}
              onClick={() => (showStop ? void stopTask(task.id) : send(false))}
            />
          </>
        }
      />
      <SessionStatus
        task={task}
        head={head}
        changes={changes}
        commits={commits}
        onOpenChanges={onOpenChanges}
        onOpenMemory={task.status === "archived" ? undefined : openMemory}
        effortAnnouncement={effortAnnouncement}
      />
    </div>
  );
}

/** Messages waiting for the turn to end: send now, edit, or drop. */
const BACKGROUND_ICON: Record<string, IconName> = {
  local_bash: "terminal",
  monitor: "eye",
};

/** What the agent runs in the background; its subagents show as chips of their own. */
function BackgroundTasks({ task }: { task: AgentTask }) {
  const tx = useTx();
  const running = (task.background ?? []).filter((background) => background.kind !== "local_agent");
  if (!running.length) return null;
  const fail = (e: unknown) =>
    notifications().notify({
      level: "error",
      title: "Couldn't stop the background task",
      body: String(e),
    });
  return (
    <div className={styles.background} aria-label={tx("Running in the background")}>
      {running.map((background) => (
        <div key={background.id} className={styles.backgroundTask}>
          <Icon name={BACKGROUND_ICON[background.kind] ?? "clock"} size={12} className={styles.muted} />
          <span className={styles.backgroundText} title={background.description}>
            {background.description || background.kind}
          </span>
          {background.startedMs != null && <Elapsed since={background.startedMs} />}
          {task.capabilities?.backgroundTasks && (
            <IconButton
              icon="stop"
              title="Stop"
              size="small"
              onClick={() => void stopBackgroundTask(task.id, background.id).catch(fail)}
            />
          )}
        </div>
      ))}
    </div>
  );
}

function Queue({ task }: { task: AgentTask }) {
  return (
    <div className={styles.queue} aria-label={tx("Queued messages")}>
      {task.queue.map((q) => (
        <QueueRow key={q.id} task={task.id} item={q} />
      ))}
    </div>
  );
}

function QueueRow({ task, item }: { task: string; item: AgentQueued }) {
  const [pending, setPending] = useState(false);
  async function run(action: (task: string, queued: string) => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    try {
      await action(task, item.id);
    } catch (e) {
      // The backend already published the current queue when it found the item gone.
      if (!isErrorKind(e, "outOfSync"))
        notifications().notify({ level: "error", title: "Couldn't update the queue", body: String(e) });
    } finally {
      setPending(false);
    }
  }
  return (
    <div className={styles.queued}>
      <Icon name="pause" size={12} className={styles.muted} />
      <span className={styles.queuedText} title={item.prompt.text}>
        {item.prompt.text || <T>Image</T>}
      </span>
      <IconButton icon="arrow-up" title="Send now" disabled={pending} onClick={() => void run(sendQueuedNow)} />
      <IconButton icon="edit" title="Edit" disabled={pending} onClick={() => void run(editQueued)} />
      <IconButton icon="close" title="Remove" disabled={pending} onClick={() => void run(removeQueued)} />
    </div>
  );
}

function ScheduleSendButton({
  task,
  draftText,
  disabled,
  stopInMenu,
}: {
  task: AgentTask;
  draftText: string;
  disabled?: boolean;
  stopInMenu: boolean;
}) {
  const tx = useTx();
  const hasDraft = !!draftText.trim();

  const scheduleDelayed = async (delaySecs: number) => {
    const text = draftText.trim();
    if (!text) return;
    try {
      await defaultAutomationsBackend.createSessionSchedule({
        taskId: task.id,
        prompt: { text, files: [], images: [] },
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
        prompt: { text, files: [], images: [] },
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

  const items: MenuItem[] = [
    ...(stopInMenu
      ? [
          { kind: "item" as const, id: "stop", label: "Stop", icon: "stop", run: () => void stopTask(task.id) },
          { kind: "separator" as const },
        ]
      : []),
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

  return (
    <IconButton
      icon="clock"
      size="small"
      title={tx(stopInMenu ? "Message Actions" : "Schedule or Loop Message")}
      aria-label={tx(stopInMenu ? "Message Actions" : "Schedule or Loop Message")}
      disabled={disabled}
      onClick={(e) => showContextMenu(e, items)}
    />
  );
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
