/**
 * Rich, click-to-inspect view for an Agent Automation:
 * renders structured configuration facts, rich Markdown prompt instructions
 * (with Rendered/Raw switch and copy support), and per-automation Run History.
 * Stays inside the Agent Automations editor tab at every width: a resizable
 * side panel beside the schedule list on wide tabs, or a full-width drill-in
 * view with a Back button on narrow tabs.
 */
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type {
  AgentAutomation_Serialize,
  AgentProvider,
  AutomationMisfirePolicy,
  AutomationPermissionMode,
  AutomationRun_Serialize,
} from "@/bindings";
import { useTx } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import {
  Badge,
  Button,
  Icon,
  IconButton,
  SegmentedControl,
  Spinner,
  T,
  Tabs,
  copyText,
  isPopupOpen,
  lockDragCursor,
  selectableText,
} from "@/ui";
import {
  describeTrigger,
  formatShortTimestamp,
  isAutomationActivelyScheduled,
  type AutomationsBackend,
} from "./automationsModel";
import { Markdown } from "./Markdown";
import { automationRunTone } from "./model";
import { agentIcon, useAgents } from "./store";
import styles from "./Automations.module.css";

const COPIED_FEEDBACK_MS = 1600;
const INSPECTOR_RUNS_PAGE_SIZE = 30;
export const DEFAULT_DRAWER_WIDTH = 500;
export const MIN_DRAWER_WIDTH = 380;
export const MAX_DRAWER_WIDTH = 720;

export function RunStatusGlyph({ status }: { status: AutomationRun_Serialize["status"] }) {
  switch (status) {
    case "running":
      return <Spinner size={13} />;
    case "needsInput":
      return <Icon name="warning" size={14} label="Needs input" />;
    case "completed":
      return <Icon name="check" size={14} label="Completed" />;
    case "failed":
      return <Icon name="error" size={14} label="Failed" />;
    case "cancelled":
      return <Icon name="minus" size={14} label="Cancelled" />;
  }
}

function formatPermissions(mode: AutomationPermissionMode, tx: (s: string) => string): string {
  switch (mode) {
    case "assisted":
      return tx("Accept edits");
    case "allowAll":
      return tx("Allow all");
    case "default":
      return tx("Ask for approval");
  }
}

function formatMisfirePolicy(policy: AutomationMisfirePolicy, tx: (s: string) => string): string {
  switch (policy) {
    case "runOnce":
      return tx("Run once on wake");
    case "skip":
      return tx("Skip missed runs");
  }
}

function formatAgentSummary(
  auto: AgentAutomation_Serialize,
  providerLabel: string,
  provider: AgentProvider | undefined,
  catalog: { config: AgentProvider["config"]; thoughtLevels?: AgentProvider["thoughtLevels"] } | undefined,
): string {
  if (!auto.config.length) return providerLabel;
  const offered = catalog?.config ?? provider?.config ?? [];
  const modelOptionId = offered.find((o) => o.category === "model")?.id ?? "model";
  const selectedModel = auto.config.find((c) => c.id === modelOptionId || c.id === "model")?.value ?? null;
  const knownOptions = [
    ...offered,
    ...(selectedModel ? ((catalog ?? provider)?.thoughtLevels?.[selectedModel] ?? []) : []),
  ];
  const parts: string[] = [providerLabel];
  for (const choice of auto.config) {
    const opt = knownOptions.find((o) => o.id === choice.id);
    const valLabel = opt?.values.find((v) => v.value === choice.value)?.name ?? choice.value;
    if (valLabel) parts.push(valLabel);
  }
  return parts.join(" · ");
}

function formatOverridesSummary(auto: AgentAutomation_Serialize, tx: ReturnType<typeof useTx>): string | null {
  const parts: string[] = [];
  const mcpCount = Object.keys(auto.mcpOverrides ?? {}).length;
  const skillCount = Object.keys(auto.skillOverrides ?? {}).length;
  if (mcpCount === 1) parts.push(tx("1 MCP override"));
  else if (mcpCount > 1) parts.push(tx`${mcpCount} MCP overrides`);
  if (skillCount === 1) parts.push(tx("1 skill override"));
  else if (skillCount > 1) parts.push(tx`${skillCount} skill overrides`);
  if (auto.memoryOverrides?.autoMemory) {
    parts.push(tx("Memory override"));
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function formatLimitsSummary(auto: AgentAutomation_Serialize, tx: ReturnType<typeof useTx>): string | null {
  const parts: string[] = [];
  if (auto.maxRuns != null) {
    const progress = `${auto.runCount}/${auto.maxRuns}`;
    parts.push(`${progress} ${tx("runs")}`);
  }
  if (auto.disableAfterMs != null) {
    const until = formatShortTimestamp(auto.disableAfterMs);
    parts.push(tx`Until ${until}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export interface AutomationInspectorProps {
  automation: AgentAutomation_Serialize;
  mode: "split" | "full";
  activeTab: "overview" | "runs";
  onTabChange: (tab: "overview" | "runs") => void;
  snapshotRuns: readonly AutomationRun_Serialize[];
  backend: AutomationsBackend;
  providerName: (id: string) => string;
  providers: readonly AgentProvider[];
  busy: boolean;
  untrustedProject: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  totalCount: number;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onRunNow: () => void;
  onToggleEnabled: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onExport: () => void;
  onDelete: () => void;
  onOpenRun: (run: AutomationRun_Serialize) => void;
  onMarkRunRead: (runId: string) => void;
  onMarkAutomationRunsRead: () => void;
  drawerWidth: number;
  maxDrawerWidth: number;
  onDrawerWidthChange: (width: number) => void;
}

export function AutomationInspector(props: AutomationInspectorProps) {
  const {
    automation,
    mode,
    activeTab,
    onTabChange,
    snapshotRuns,
    backend,
    providerName,
    providers,
    busy,
    untrustedProject,
    hasPrev,
    hasNext,
    totalCount,
    onPrev,
    onNext,
    onClose,
    onRunNow,
    onToggleEnabled,
    onEdit,
    onDuplicate,
    onExport,
    onDelete,
    onOpenRun,
    onMarkRunRead,
    onMarkAutomationRunsRead,
    drawerWidth,
    maxDrawerWidth,
    onDrawerWidthChange,
  } = props;

  const tx = useTx();
  const project = useProject((s) => s.project);
  const catalog = useAgents((s) => s.modelCatalogs.get(automation.provider));
  const [promptView, setPromptView] = useState<"rendered" | "raw">("rendered");
  const [copiedForId, setCopiedForId] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const cancelResizeRef = useRef<(() => void) | null>(null);

  const fetchKey = `${automation.id}:${automation.runCount}`;
  const [fetchedRunsState, setFetchedRunsState] = useState<{
    key: string;
    automationId: string;
    runs: AutomationRun_Serialize[];
    nextCursor: number | null;
    loadingMore: boolean;
  }>({
    key: "",
    automationId: "",
    runs: [],
    nextCursor: null,
    loadingMore: false,
  });

  const copiedPrompt = copiedForId === automation.id;

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [automation.id, activeTab]);

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      cancelResizeRef.current?.();
    },
    [],
  );

  // Fetch per-automation paginated runs when the Recent Runs tab is active so older runs beyond
  // the global snapshot cap remain accessible.
  useEffect(() => {
    if (activeTab !== "runs" || !backend.runs) return;
    let cancelled = false;
    void backend
      .runs(automation.id, null, INSPECTOR_RUNS_PAGE_SIZE)
      .then((page) => {
        if (cancelled) return;
        setFetchedRunsState({
          key: fetchKey,
          automationId: automation.id,
          runs: page.runs,
          nextCursor: page.nextCursor ?? null,
          loadingMore: false,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setFetchedRunsState((prev) => ({
          ...prev,
          key: fetchKey,
          automationId: automation.id,
          loadingMore: false,
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, automation.id, fetchKey, backend]);

  // In narrow full-width mode the list unmounts; keep focus inside the inspector panel so Tab/Escape work cleanly.
  useEffect(() => {
    if (mode !== "full") return;
    const panel = drawerRef.current;
    const active = document.activeElement;
    if (!panel || (active && active !== document.body && panel.contains(active))) return;
    panel.focus({ preventScroll: true });
  }, [mode]);

  // Keyboard navigation while inspector is open: Alt+Up/Down steps between automations,
  // and Escape returns to the list when no higher popup/dialog is open.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        if (e.key === "ArrowUp" && hasPrev) {
          e.preventDefault();
          onPrev();
          return;
        }
        if (e.key === "ArrowDown" && hasNext) {
          e.preventDefault();
          onNext();
          return;
        }
      }
      if (e.key === "Escape" && !isPopupOpen()) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [hasPrev, hasNext, onPrev, onNext, onClose]);

  const automationRuns = useMemo(() => {
    const fromSnapshot = snapshotRuns.filter((r) => r.automationId === automation.id);
    if (fetchedRunsState.automationId !== automation.id || fetchedRunsState.runs.length === 0) {
      return fromSnapshot;
    }
    const byId = new Map<string, AutomationRun_Serialize>();
    for (const r of fromSnapshot) byId.set(r.id, r);
    const merged = [...fromSnapshot];
    for (const r of fetchedRunsState.runs) {
      if (!byId.has(r.id)) {
        byId.set(r.id, r);
        merged.push(r);
      }
    }
    return merged.sort((a, b) => b.runNumber - a.runNumber || (b.startedMs ?? 0) - (a.startedMs ?? 0));
  }, [snapshotRuns, fetchedRunsState, automation.id]);

  const loadingRuns = activeTab === "runs" && Boolean(backend.runs) && fetchedRunsState.key !== fetchKey;

  const hasMoreRuns =
    fetchedRunsState.automationId === automation.id && fetchedRunsState.nextCursor != null && Boolean(backend.runs);

  const handleLoadMoreRuns = async () => {
    if (!backend.runs || fetchedRunsState.automationId !== automation.id || fetchedRunsState.nextCursor == null) return;
    const cursor = fetchedRunsState.nextCursor;
    setFetchedRunsState((prev) => ({ ...prev, loadingMore: true }));
    try {
      const page = await backend.runs(automation.id, cursor, INSPECTOR_RUNS_PAGE_SIZE);
      setFetchedRunsState((prev) => {
        if (prev.automationId !== automation.id) return prev;
        const seen = new Set(prev.runs.map((r) => r.id));
        return {
          key: fetchKey,
          automationId: automation.id,
          runs: [...prev.runs, ...page.runs.filter((r) => !seen.has(r.id))],
          nextCursor: page.nextCursor ?? null,
          loadingMore: false,
        };
      });
    } catch {
      setFetchedRunsState((prev) => (prev.automationId === automation.id ? { ...prev, loadingMore: false } : prev));
    }
  };

  const handleCopyPrompt = () => {
    const id = automation.id;
    void copyText(automation.prompt.text).then(() => {
      setCopiedForId(id);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedForId((cur) => (cur === id ? null : cur)), COPIED_FEEDBACK_MS);
    });
  };

  const startDrawerResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    cancelResizeRef.current?.();
    const releaseCursor = lockDragCursor("ew-resize");
    const startX = e.clientX;
    const startWidth = drawerRef.current?.getBoundingClientRect().width ?? drawerWidth;
    const upperBound = Math.max(MIN_DRAWER_WIDTH, Math.min(MAX_DRAWER_WIDTH, maxDrawerWidth));
    const onMove = (ev: PointerEvent) => {
      if (!(ev.buttons & 1)) {
        stop();
        return;
      }
      const next = Math.round(Math.max(MIN_DRAWER_WIDTH, Math.min(upperBound, startWidth + (startX - ev.clientX))));
      onDrawerWidthChange(next);
    };
    const stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
      releaseCursor();
      cancelResizeRef.current = null;
    };
    cancelResizeRef.current = stop;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
  };

  const provider = providers.find((p) => p.id === automation.provider);
  const providerLabel = providerName(automation.provider);
  const agentSummary = formatAgentSummary(automation, providerLabel, provider, catalog);
  const limitsSummary = formatLimitsSummary(automation, tx);
  const overridesSummary = formatOverridesSummary(automation, tx);
  const isActive = isAutomationActivelyScheduled(automation);
  const markdownCwd = automation.workspace.kind === "project" ? automation.workspace.root : (project?.root ?? "");
  const markdownProjectRoot = automation.workspace.kind === "project" ? automation.workspace.root : null;
  const markdownIsolation = automation.workspace.kind === "project" ? automation.workspace.isolation : undefined;
  const runCountDisplay = Math.max(automation.runCount, automationRuns.length);

  const workspaceText =
    automation.workspace.kind === "chatOnly"
      ? tx("Chat only")
      : automation.workspace.isolation === "worktree"
        ? automation.workspace.base
          ? `${basename(automation.workspace.root)} · ${tx("Worktree")} (${automation.workspace.base})`
          : `${basename(automation.workspace.root)} · ${tx("Worktree")}`
        : `${basename(automation.workspace.root)} · ${tx("Local checkout")}`;

  const nextRunText = !automation.enabled
    ? tx("Paused")
    : automation.nextRunMs != null
      ? formatShortTimestamp(automation.nextRunMs)
      : automation.trigger.kind === "manual"
        ? tx("Manual only")
        : tx("None scheduled");

  const updatedText = automation.updatedMs ? formatShortTimestamp(automation.updatedMs) : null;

  const content = (
    <div className={styles.inspectorShell}>
      <header className={styles.inspectorHeader}>
        <div className={styles.inspectorTitleGroup}>
          {mode === "full" && (
            <Button
              variant="ghost"
              size="small"
              icon="arrow-left"
              className={styles.inspectorBackBtn}
              onClick={onClose}
            >
              <T>Back</T>
            </Button>
          )}
          <span
            className={clsx(styles.statusDot, isActive && styles.statusDotOn)}
            title={isActive ? tx("Active") : automation.enabled ? tx("Idle") : tx("Paused")}
          />
          <Icon name={agentIcon(automation.provider, providers)} size={16} label={providerLabel} />
          <h3 className={styles.inspectorTitle} title={automation.name}>
            {automation.name}
          </h3>
          {!automation.enabled && (
            <span className={styles.tag}>
              <T>Paused</T>
            </span>
          )}
          {automation.allowAgentSchedule && (
            <span className={styles.tag}>
              <T>Self-scheduling</T>
            </span>
          )}
        </div>

        <div className={styles.inspectorHeaderActions}>
          {totalCount > 1 && (
            <div className={styles.inspectorStepper}>
              <IconButton
                icon="arrow-up"
                size="small"
                title="Previous Automation"
                shortcut="Alt+Up"
                disabled={!hasPrev}
                onClick={onPrev}
              />
              <IconButton
                icon="arrow-down"
                size="small"
                title="Next Automation"
                shortcut="Alt+Down"
                disabled={!hasNext}
                onClick={onNext}
              />
            </div>
          )}
          <Button size="small" icon="run" disabled={busy || untrustedProject} onClick={onRunNow}>
            <T>Run Now</T>
          </Button>
          <IconButton icon="edit" size="small" title="Edit Automation" disabled={untrustedProject} onClick={onEdit} />
          {mode === "split" && <IconButton icon="close" size="small" title="Close" onClick={onClose} />}
        </div>
      </header>

      <div className={styles.inspectorTabs}>
        <Tabs
          variant="compact"
          activeId={activeTab}
          onSelect={(id) => onTabChange(id as "overview" | "runs")}
          items={[
            {
              id: "overview",
              label: <T>Overview</T>,
              text: "Overview",
            },
            {
              id: "runs",
              label: <T>Recent Runs</T>,
              text: "Recent Runs",
              trailing:
                automation.unreadRuns > 0 ? (
                  <span className={clsx(styles.tag, styles.tagUnread)}>{automation.unreadRuns}</span>
                ) : runCountDisplay > 0 ? (
                  <span className={styles.tabBadge}>{runCountDisplay}</span>
                ) : undefined,
            },
          ]}
        />
      </div>

      <div ref={bodyRef} className={styles.inspectorBody}>
        {activeTab === "overview" ? (
          <div className={styles.inspectorOverview}>
            {automation.pausedReason && (
              <div className={styles.bannerWarn} role="status">
                <div className={styles.bannerLeft}>
                  <Icon name="warning" size={14} />
                  <span>{automation.pausedReason}</span>
                </div>
              </div>
            )}

            {automation.nextRunOverrideMs != null && (
              <div className={styles.overrideCard} data-testid="inspector-override">
                <div className={styles.overrideHeader}>
                  <span className={styles.overrideTitle}>
                    <strong>
                      <T>Next run override:</T>
                    </strong>
                    <span>{formatShortTimestamp(automation.nextRunOverrideMs)}</span>
                  </span>
                </div>
                {automation.nextPromptOverride && (
                  <div className={clsx(styles.inspectorOverridePrompt, selectableText)}>
                    {automation.nextPromptOverride}
                  </div>
                )}
              </div>
            )}

            <dl className={styles.inspectorSpecGrid}>
              <div className={styles.inspectorSpecItem}>
                <dt className={styles.inspectorSpecLabel}>
                  <T>Schedule</T>
                </dt>
                <dd className={styles.inspectorSpecValue}>{describeTrigger(automation.trigger, tx)}</dd>
              </div>
              <div className={styles.inspectorSpecItem}>
                <dt className={styles.inspectorSpecLabel}>
                  <T>Next run</T>
                </dt>
                <dd className={styles.inspectorSpecValue}>
                  <span>{nextRunText}</span>
                  {automation.enabled && automation.nextRunOverrideMs != null && (
                    <span className={styles.tag}>
                      <T>Scheduled by agent</T>
                    </span>
                  )}
                </dd>
              </div>
              <div className={styles.inspectorSpecItem}>
                <dt className={styles.inspectorSpecLabel}>
                  <T>Workspace</T>
                </dt>
                <dd
                  className={styles.inspectorSpecValue}
                  title={automation.workspace.kind === "project" ? automation.workspace.root : undefined}
                >
                  {workspaceText}
                </dd>
              </div>
              <div className={styles.inspectorSpecItem}>
                <dt className={styles.inspectorSpecLabel}>
                  <T>Session</T>
                </dt>
                <dd className={styles.inspectorSpecValue}>
                  {automation.continuity === "sameTask" ? tx("Rolling session") : tx("Fresh session")}
                </dd>
              </div>
              <div className={styles.inspectorSpecItem}>
                <dt className={styles.inspectorSpecLabel}>
                  <T>Agent</T>
                </dt>
                <dd className={styles.inspectorSpecValue}>{agentSummary}</dd>
              </div>
              <div className={styles.inspectorSpecItem}>
                <dt className={styles.inspectorSpecLabel}>
                  <T>Permissions</T>
                </dt>
                <dd className={styles.inspectorSpecValue}>{formatPermissions(automation.permissions, tx)}</dd>
              </div>
              {limitsSummary && (
                <div className={styles.inspectorSpecItem}>
                  <dt className={styles.inspectorSpecLabel}>
                    <T>Limits</T>
                  </dt>
                  <dd className={styles.inspectorSpecValue}>{limitsSummary}</dd>
                </div>
              )}
              {automation.misfirePolicy && (
                <div className={styles.inspectorSpecItem}>
                  <dt className={styles.inspectorSpecLabel}>
                    <T>Misfire policy</T>
                  </dt>
                  <dd className={styles.inspectorSpecValue}>{formatMisfirePolicy(automation.misfirePolicy, tx)}</dd>
                </div>
              )}
              {overridesSummary && (
                <div className={clsx(styles.inspectorSpecItem, styles.inspectorSpecWide)}>
                  <dt className={styles.inspectorSpecLabel}>
                    <T>Overrides</T>
                  </dt>
                  <dd className={styles.inspectorSpecValue}>{overridesSummary}</dd>
                </div>
              )}
            </dl>

            <section className={styles.inspectorSection}>
              <div className={styles.inspectorSectionHeader}>
                <span className={styles.inspectorSectionTitle}>
                  <T>Prompt Instructions</T>
                </span>
                <div className={styles.inspectorSectionActions}>
                  <SegmentedControl
                    aria-label="Prompt format"
                    options={[
                      { value: "rendered", label: "Rendered" },
                      { value: "raw", label: "Raw" },
                    ]}
                    value={promptView}
                    onChange={setPromptView}
                  />
                  <Button
                    variant="ghost"
                    size="small"
                    icon={copiedPrompt ? "check" : "copy"}
                    disabled={!automation.prompt.text}
                    onClick={handleCopyPrompt}
                  >
                    {copiedPrompt ? <T>Copied</T> : <T>Copy</T>}
                  </Button>
                </div>
              </div>

              <div className={styles.inspectorPromptSurface}>
                {!automation.prompt.text.trim() ? (
                  <p className={styles.inspectorEmptyHint}>
                    <T>No prompt instructions</T>
                  </p>
                ) : promptView === "rendered" ? (
                  <div
                    className={clsx(styles.inspectorPromptBody, selectableText)}
                    role="document"
                    aria-label={tx("Prompt Instructions")}
                  >
                    <Markdown
                      text={automation.prompt.text}
                      cwd={markdownCwd}
                      projectRoot={markdownProjectRoot}
                      isolation={markdownIsolation}
                    />
                  </div>
                ) : (
                  <pre className={clsx(styles.inspectorRawPrompt, selectableText)} aria-label={tx("Raw Markdown")}>
                    <code>{automation.prompt.text}</code>
                  </pre>
                )}
              </div>
            </section>
          </div>
        ) : (
          <div className={styles.inspectorRuns}>
            {automation.unreadRuns > 0 && (
              <div className={styles.inspectorRunsBar}>
                <span className={styles.fieldHint}>
                  {automation.unreadRuns === 1 ? tx("1 unread run") : tx`${automation.unreadRuns} unread runs`}
                </span>
                <Button size="small" icon="check" onClick={onMarkAutomationRunsRead}>
                  <T>Mark All as Read</T>
                </Button>
              </div>
            )}

            {loadingRuns && automationRuns.length === 0 ? (
              <div className={styles.inspectorRunsEmpty}>
                <Spinner size={14} />
              </div>
            ) : automationRuns.length === 0 ? (
              <div className={styles.inspectorRunsEmpty}>
                <p className={styles.emptyDesc}>
                  <T>No automation runs yet</T>
                </p>
                <Button size="small" icon="run" disabled={busy || untrustedProject} onClick={onRunNow}>
                  <T>Run Now</T>
                </Button>
              </div>
            ) : (
              <div className={styles.listFrame}>
                {automationRuns.map((run) => (
                  <div
                    key={run.id}
                    data-testid={`inspector-run-${run.id}`}
                    className={clsx(styles.row, styles.inspectorRunRow)}
                    onClick={() => onOpenRun(run)}
                  >
                    <div className={styles.rowLeading}>
                      <RunStatusGlyph status={run.status} />
                    </div>
                    <div className={styles.rowContent}>
                      <div className={styles.rowTop}>
                        <div className={styles.rowTitleLine}>
                          <span className={styles.rowTitle}>
                            <span className={styles.mono}>#{run.runNumber}</span>
                          </span>
                          {run.status === "needsInput" && (
                            <span className={clsx(styles.tag, styles.tagWarn)}>
                              <Icon name="warning" size={11} />
                              <T>Needs approval</T>
                            </span>
                          )}
                          {run.unread && (
                            <Badge tone={automationRunTone(run.status)}>
                              <T>Unread</T>
                            </Badge>
                          )}
                          {run.origin.kind === "scheduled" && run.origin.catchUp && (
                            <span className={styles.tag}>
                              <T>Catch-up</T>
                            </span>
                          )}
                        </div>
                        <div className={styles.rowActions} onClick={(e) => e.stopPropagation()}>
                          {run.unread && (
                            <IconButton
                              icon="check"
                              size="small"
                              title="Mark as Read"
                              onClick={() => onMarkRunRead(run.id)}
                            />
                          )}
                          {run.taskId && (
                            <Button size="small" onClick={() => onOpenRun(run)}>
                              <T>Open Session</T>
                            </Button>
                          )}
                        </div>
                      </div>
                      {run.error && (
                        <div className={styles.rowPrompt} data-no-tooltip="" style={{ color: "var(--danger)" }}>
                          {run.error}
                        </div>
                      )}
                      <div className={styles.rowMeta}>
                        <span>{formatShortTimestamp(run.startedMs)}</span>
                        <span>·</span>
                        <span>{run.origin.kind === "manual" ? tx("Manual run") : tx("Scheduled run")}</span>
                        {run.branch && (
                          <>
                            <span>·</span>
                            <span className={styles.mono}>{run.branch}</span>
                          </>
                        )}
                        {(run.added > 0 || run.removed > 0) && (
                          <>
                            <span>·</span>
                            <span className={styles.diffAdded}>+{run.added}</span>
                            <span className={styles.diffRemoved}>-{run.removed}</span>
                          </>
                        )}
                        {run.worktreeCleaned && (
                          <>
                            <span>·</span>
                            <span>
                              <T>Zero-diff worktree cleaned</T>
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
                {hasMoreRuns && (
                  <div className={clsx(styles.row, styles.rowCenter)}>
                    <Button
                      size="small"
                      disabled={fetchedRunsState.loadingMore}
                      onClick={() => void handleLoadMoreRuns()}
                    >
                      <T>Show more</T>
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <footer className={styles.inspectorFooter}>
        <div className={styles.inspectorFooterMeta}>
          {updatedText && <span>{tx`Updated ${updatedText}`}</span>}
          {updatedText && <span>·</span>}
          <span>
            {runCountDisplay === 0
              ? tx("No runs yet")
              : runCountDisplay === 1
                ? tx("1 run")
                : tx`${runCountDisplay} runs`}
          </span>
        </div>
        <div className={styles.inspectorFooterActions}>
          <Button
            variant="ghost"
            size="small"
            icon={automation.enabled ? "pause" : "resume"}
            disabled={busy || untrustedProject}
            onClick={onToggleEnabled}
          >
            {automation.enabled ? <T>Pause Schedule</T> : <T>Resume Schedule</T>}
          </Button>
          <IconButton
            icon="copy"
            size="small"
            title="Duplicate"
            disabled={busy || untrustedProject}
            onClick={onDuplicate}
          />
          <IconButton
            icon="export"
            size="small"
            title="Export .automation.md…"
            disabled={untrustedProject}
            onClick={onExport}
          />
          <IconButton
            icon="trash"
            size="small"
            tone="danger"
            title="Delete…"
            disabled={busy || untrustedProject}
            onClick={onDelete}
          />
        </div>
      </footer>
    </div>
  );

  return (
    <aside
      ref={drawerRef}
      tabIndex={-1}
      className={mode === "split" ? styles.inspectorDrawer : styles.inspectorFull}
      style={mode === "split" ? { width: drawerWidth } : undefined}
      aria-label={automation.name}
      data-testid="automation-inspector"
      data-inspector-mode={mode}
    >
      {mode === "split" && (
        <div
          className={styles.inspectorResizeHandle}
          role="separator"
          aria-orientation="vertical"
          aria-label={tx("Resize inspector")}
          onPointerDown={startDrawerResize}
          onDoubleClick={() => onDrawerWidthChange(DEFAULT_DRAWER_WIDTH)}
        />
      )}
      {content}
    </aside>
  );
}
