/**
 * Automations Dashboard editor tab: manage persistent local & remote schedules,
 * inspect Run History, import/export portable `.automation.md` templates, and
 * open any background run directly in `SessionEditor`.
 */
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentAutomation_Serialize, AutomationRun_Serialize } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  Icon,
  IconButton,
  SearchField,
  Select,
  T,
  Tabs,
  copyText,
  showContextMenu,
  type MenuItem,
} from "@/ui";
import { notifications, type EditorInput } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import {
  AutomationInspector,
  DEFAULT_DRAWER_WIDTH,
  MAX_DRAWER_WIDTH,
  MIN_DRAWER_WIDTH,
  RunStatusGlyph,
} from "./AutomationInspector";
import {
  compareAutomationsBySchedule,
  defaultAutomationsBackend,
  describeTrigger,
  formatShortTimestamp,
  isAutomationActivelyScheduled,
  loadMoreRuns,
  openAutomationDialog,
  refreshAutomations,
  setAutomationsTab,
  useAutomations,
  useAutomationsSync,
  type AutomationsBackend,
} from "./automationsModel";
import { useAgentSettings } from "@/platform/agentSettings";
import { AUTOMATIONS_PAGE, automationRunTone } from "./model";
import { agentIcon, openTask, useAgents } from "./store";
import styles from "./Automations.module.css";

const STARTER_TEMPLATES = [
  {
    name: "Morning PR & CI Triage",
    sub: "Weekdays · 09:00 · Isolated Git worktree",
    prompt:
      "Inspect open pull requests and recent CI workflow runs for this repository, summarize any failures or review blockers, and propose minimal fixes without pushing.",
  },
  {
    name: "Nightly Test & Lint Sweep",
    sub: "Daily · 22:00 · Isolated Git worktree",
    prompt:
      "Run the repository's fast test and lint checks, identify any flaky or failing suites, and prepare a concise diagnostic summary.",
  },
  {
    name: "Weekly Dependency & Security Audit",
    sub: "Weekly · Mon 09:00 · Isolated Git worktree",
    prompt:
      "Audit Cargo and npm dependencies for advisories or outdated minor versions and report safe upgrade candidates.",
  },
] as const;

const WIDE_INSPECTOR_MIN_WIDTH = 900;

export function AutomationsEditor({
  backend = defaultAutomationsBackend,
}: {
  input?: EditorInput;
  backend?: AutomationsBackend;
}) {
  useAutomationsSync(backend);
  const tx = useTx();
  const agentSettings = useAgentSettings();
  const project = useProject((s) => s.project);
  const providers = useAgents((s) => s.providers);
  const snapshot = useAutomations((s) => s.snapshot);
  const loadError = useAutomations((s) => s.error);
  const activeTab = useAutomations((s) => s.activeTab);
  const focusAutomationId = useAutomations((s) => s.focusAutomationId);
  const focusSeq = useAutomations((s) => s.focusSeq);
  const editorRef = useRef<HTMLDivElement>(null);
  const scrollBodyRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const rowButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastScrolledFocusRef = useRef<string | null>(null);
  const inspectorTriggerRef = useRef<HTMLElement | null>(null);
  const untrustedProject = Boolean(project && !project.trusted);
  const [autoStartOverride, setAutoStartOverride] = useState<boolean | null>(null);
  const autoStartEnabled = Boolean(autoStartOverride ?? agentSettings.automations.autoStartService);

  const [editorWidth, setEditorWidth] = useState(0);
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<"overview" | "runs">("overview");
  const [inspectorPopupSize, setInspectorPopupSize] = useState<{ w: number; h: number } | null>(null);
  const [drawerWidth, setDrawerWidth] = useState(DEFAULT_DRAWER_WIDTH);

  const [query, setQuery] = useState("");
  const [runFilter, setRunFilter] = useState<"all" | "unread" | "needsInput">("all");
  const [busyId, setBusyId] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importChatOnly, setImportChatOnly] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const [exportState, setExportState] = useState<{ name: string; markdown: string } | null>(null);

  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;

  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.clientWidth || el.getBoundingClientRect().width);
      setEditorWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const filteredAutomations = useMemo(() => {
    const q = query.trim().toLowerCase();
    return snapshot.automations
      .filter((a) => {
        if (!q) return true;
        return (
          a.name.toLowerCase().includes(q) ||
          a.prompt.text.toLowerCase().includes(q) ||
          a.provider.toLowerCase().includes(q)
        );
      })
      .sort(compareAutomationsBySchedule);
  }, [snapshot.automations, query]);

  const filteredRuns = useMemo(() => {
    const q = query.trim().toLowerCase();
    return snapshot.runs.filter((r) => {
      if (runFilter === "unread" && !r.unread) return false;
      if (runFilter === "needsInput" && r.status !== "needsInput") return false;
      if (!q) return true;
      return r.automationName.toLowerCase().includes(q) || r.provider.toLowerCase().includes(q);
    });
  }, [snapshot.runs, query, runFilter]);

  const inspectedAutomation = useMemo(() => {
    if (!inspectedId || activeTab !== "schedules") return null;
    return (
      filteredAutomations.find((a) => a.id === inspectedId) ??
      snapshot.automations.find((a) => a.id === inspectedId) ??
      null
    );
  }, [inspectedId, activeTab, filteredAutomations, snapshot.automations]);

  const inspectedIndex = useMemo(
    () => (inspectedAutomation ? filteredAutomations.findIndex((a) => a.id === inspectedAutomation.id) : -1),
    [inspectedAutomation, filteredAutomations],
  );

  const wideInspector = editorWidth >= WIDE_INSPECTOR_MIN_WIDTH;
  const drawerOpen = Boolean(wideInspector && inspectedAutomation);
  const maxDrawerWidth = Math.max(MIN_DRAWER_WIDTH, Math.min(MAX_DRAWER_WIDTH, editorWidth - 420));
  const effectiveDrawerWidth = Math.min(drawerWidth, maxDrawerWidth);

  const openInspector = (id: string, tab: "overview" | "runs" = "overview", trigger?: HTMLElement | null) => {
    if (trigger) inspectorTriggerRef.current = trigger;
    else inspectorTriggerRef.current = rowButtonRefs.current.get(id) ?? null;
    setInspectedId(id);
    setInspectorTab(tab);
  };

  const closeInspector = (restoreFocus = false) => {
    const lastId = inspectedId;
    setInspectedId(null);
    if (restoreFocus && wideInspector) {
      const target = (lastId ? rowButtonRefs.current.get(lastId) : null) ?? inspectorTriggerRef.current;
      requestAnimationFrame(() => {
        if (target?.isConnected) target.focus({ preventScroll: true });
      });
    }
  };

  const stepInspector = (delta: -1 | 1) => {
    if (inspectedIndex < 0) return;
    const next = filteredAutomations[inspectedIndex + delta];
    if (!next) return;
    setInspectedId(next.id);
    inspectorTriggerRef.current = rowButtonRefs.current.get(next.id) ?? null;
    rowRefs.current.get(next.id)?.scrollIntoView?.({ block: "nearest" });
  };

  useEffect(() => {
    if (scrollBodyRef.current) scrollBodyRef.current.scrollTop = 0;
  }, [activeTab]);

  useEffect(() => {
    if (activeTab !== "schedules" || !focusAutomationId) return;
    const token = `${focusSeq}:${focusAutomationId}`;
    if (lastScrolledFocusRef.current === token) return;
    const el = rowRefs.current.get(focusAutomationId);
    if (!el) return;
    lastScrolledFocusRef.current = token;
    el.scrollIntoView?.({ block: "nearest" });
  }, [activeTab, focusAutomationId, focusSeq, filteredAutomations]);

  const handleToggleEnabled = async (auto: AgentAutomation_Serialize) => {
    setBusyId(auto.id);
    try {
      await backend.setEnabled(auto.id, !auto.enabled);
      await refreshAutomations(backend);
    } catch (e: unknown) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't update automation"),
        body: String(e),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleRunNow = async (auto: AgentAutomation_Serialize) => {
    setBusyId(auto.id);
    try {
      const run = await backend.runNow(auto.id);
      await refreshAutomations(backend);
      setAutomationsTab("runs");
      if (run.taskId) openTask(run.taskId);
    } catch (e: unknown) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't start automation run"),
        body: String(e),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleDuplicate = async (auto: AgentAutomation_Serialize) => {
    setBusyId(auto.id);
    try {
      await backend.save({
        name: `${auto.name} (Copy)`,
        enabled: false,
        prompt: auto.prompt,
        workspace: auto.workspace,
        continuity: auto.continuity,
        provider: auto.provider,
        config: auto.config,
        permissions: auto.permissions,
        mcpOverrides: auto.mcpOverrides,
        skillOverrides: auto.skillOverrides,
        memoryOverrides: auto.memoryOverrides ?? null,
        trigger: auto.trigger,
        allowAgentSchedule: auto.allowAgentSchedule ?? false,
        misfirePolicy: auto.misfirePolicy ?? null,
        disableAfterMs: auto.disableAfterMs ?? null,
        maxRuns: auto.maxRuns ?? null,
      });
      await refreshAutomations(backend);
    } catch (e: unknown) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't duplicate automation"),
        body: String(e),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (auto: AgentAutomation_Serialize) => {
    const ok = await confirm({
      title: "Delete Automation",
      message: tx`Delete “${auto.name}”? Existing session transcripts from past runs are preserved.`,
      ok: "Delete",
      icon: "warning",
    });
    if (!ok) return;
    setBusyId(auto.id);
    try {
      await backend.remove(auto.id);
      await refreshAutomations(backend);
    } catch (e: unknown) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't delete automation"),
        body: String(e),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleExport = async (auto: AgentAutomation_Serialize) => {
    try {
      const markdown = await backend.exportMarkdown(auto.id);
      setExportState({ name: auto.name, markdown });
    } catch (e: unknown) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't export automation"),
        body: String(e),
      });
    }
  };

  const handleImport = async () => {
    if (!importText.trim()) {
      setImportError(tx("Paste a .automation.md template first."));
      return;
    }
    setImportError(null);
    try {
      const fallbackProvider = providers[0]?.id ?? "claude";
      await backend.importMarkdown(importText, importChatOnly || !project?.root, fallbackProvider);
      await refreshAutomations(backend);
      setImportOpen(false);
      setImportText("");
    } catch (e: unknown) {
      setImportError(e instanceof Error ? e.message : String(e));
    }
  };

  const handlePauseAll = async () => {
    try {
      await backend.pauseAll(false);
      await refreshAutomations(backend);
    } catch (e: unknown) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't pause automations"),
        body: String(e),
      });
    }
  };

  const handleToggleAutoStart = async (next: boolean) => {
    const prev = autoStartEnabled;
    setAutoStartOverride(next);
    try {
      if (backend.setAutoStartService) {
        await backend.setAutoStartService(next);
      } else {
        await defaultAutomationsBackend.setAutoStartService!(next);
      }
      await refreshAutomations(backend);
    } catch (e: unknown) {
      setAutoStartOverride(prev);
      notifications().notify({
        level: "error",
        title: tx("Couldn't update automation"),
        body: String(e),
      });
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await backend.markRead(null, null);
      await refreshAutomations(backend);
    } catch (e: unknown) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't mark runs as read"),
        body: String(e),
      });
    }
  };

  const handleOpenRun = async (run: AutomationRun_Serialize) => {
    if (run.unread) {
      await backend.markRead(run.id, null).catch(() => {});
      void refreshAutomations(backend);
    }
    if (run.taskId) {
      openTask(run.taskId);
    }
  };

  const { host } = snapshot;
  const projectActiveSchedules = useMemo(
    () => snapshot.automations.filter(isAutomationActivelyScheduled).length,
    [snapshot.automations],
  );

  const headerMoreMenu = (): MenuItem[] => [
    {
      kind: "item",
      id: "import",
      label: "Import .automation.md",
      icon: "download",
      disabled: untrustedProject,
      run: () => setImportOpen(true),
    },
    ...(projectActiveSchedules > 0
      ? [
          {
            kind: "item" as const,
            id: "pause-all",
            label: "Pause All",
            icon: "pause",
            disabled: untrustedProject,
            run: () => void handlePauseAll(),
          },
        ]
      : []),
  ];

  const automationMenu = (auto: AgentAutomation_Serialize): MenuItem[] => [
    {
      kind: "item",
      id: "inspect",
      label: "Inspect",
      icon: "eye",
      run: () => openInspector(auto.id, "overview"),
    },
    { kind: "separator" },
    {
      kind: "item",
      id: "run-now",
      label: "Run Now",
      icon: "run",
      run: () => void handleRunNow(auto),
    },
    {
      kind: "item",
      id: "toggle",
      label: auto.enabled ? "Pause Schedule" : "Resume Schedule",
      icon: auto.enabled ? "pause" : "resume",
      run: () => void handleToggleEnabled(auto),
    },
    { kind: "separator" },
    {
      kind: "item",
      id: "edit",
      label: "Edit…",
      icon: "edit",
      run: () => {
        if (!wideInspector) closeInspector();
        openAutomationDialog({ editing: auto });
      },
    },
    {
      kind: "item",
      id: "duplicate",
      label: "Duplicate",
      icon: "copy",
      run: () => void handleDuplicate(auto),
    },
    {
      kind: "item",
      id: "export",
      label: "Export .automation.md…",
      icon: "export",
      run: () => {
        if (!wideInspector) closeInspector();
        void handleExport(auto);
      },
    },
    { kind: "separator" },
    {
      kind: "item",
      id: "delete",
      label: "Delete…",
      icon: "trash",
      run: () => {
        if (!wideInspector) closeInspector();
        void handleDelete(auto);
      },
    },
  ];

  return (
    <div ref={editorRef} className={styles.editor} data-testid="automations-editor">
      <div className={styles.topChrome}>
        <div className={clsx(styles.column, drawerOpen && styles.columnWide)}>
          <header className={styles.header}>
            <div className={styles.headerMain}>
              <h2 className={styles.headerTitle}>
                <T>Agent Automations</T>
              </h2>
              <span className={styles.hostMeta} data-testid="scheduler-host-pill">
                <span
                  className={clsx(styles.statusDot, host.activeSchedules > 0 && styles.statusDotOn)}
                  aria-hidden="true"
                />
                {host.remote && <Icon name="remote" size={12} />}
                <span>{host.remote ? tx("Remote Daemon") : tx("Local Host")}</span>
                <span>·</span>
                <span>
                  {host.activeSchedules === 1 ? tx("1 active schedule") : tx`${host.activeSchedules} active schedules`}
                </span>
                {host.bootServiceRegistered && (
                  <>
                    <span>·</span>
                    <span>
                      <T>Auto-starts on login</T>
                    </span>
                  </>
                )}
              </span>
            </div>

            <div className={styles.headerActions}>
              <Button
                variant="primary"
                size="small"
                icon="plus"
                disabled={untrustedProject}
                onClick={() => openAutomationDialog()}
              >
                <T>New Automation</T>
              </Button>
              <IconButton
                icon="settings"
                title="Automation Settings"
                onClick={() => void executeAction("file.settings", AUTOMATIONS_PAGE)}
              />
              <IconButton icon="more" title="Options" onClick={(e) => showContextMenu(e, headerMoreMenu())} />
            </div>
          </header>

          <div className={styles.navRow}>
            <Tabs
              variant="compact"
              activeId={activeTab}
              onSelect={(id) => {
                if (id !== "schedules") setInspectedId(null);
                setAutomationsTab(id as "schedules" | "runs");
              }}
              items={[
                {
                  id: "schedules",
                  label: <T>Schedules</T>,
                  text: "Schedules",
                  trailing: snapshot.automations.length ? (
                    <span className={styles.tabBadge}>{snapshot.automations.length}</span>
                  ) : undefined,
                },
                {
                  id: "runs",
                  label: <T>Run History</T>,
                  text: "Run History",
                  trailing:
                    host.unreadRuns > 0 ? (
                      <span className={clsx(styles.tag, styles.tagUnread)}>{host.unreadRuns}</span>
                    ) : snapshot.runs.length ? (
                      <span className={styles.tabBadge}>{snapshot.runs.length}</span>
                    ) : undefined,
                },
              ]}
            />

            <div className={styles.navControls}>
              <div className={styles.searchWrap}>
                <SearchField
                  value={query}
                  onChange={setQuery}
                  clearable
                  placeholder={tx("Filter automations and runs")}
                  aria-label={tx("Filter automations and runs")}
                />
              </div>
              {activeTab === "runs" && (
                <>
                  <Select
                    variant="ghost"
                    aria-label={tx("Run filter")}
                    value={runFilter}
                    options={[
                      { value: "all", label: tx("All runs") },
                      { value: "unread", label: tx("Unread only") },
                      { value: "needsInput", label: tx("Waiting for input") },
                    ]}
                    onChange={(v) => setRunFilter(v as "all" | "unread" | "needsInput")}
                  />
                  {host.unreadRuns > 0 && (
                    <Button size="small" icon="check" onClick={() => void handleMarkAllRead()}>
                      <T>Mark All as Read</T>
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className={styles.workspaceSplit}>
        <div ref={scrollBodyRef} className={styles.scrollBody} data-testid="automations-scroll-body">
          <div className={clsx(styles.column, drawerOpen && styles.columnSplit, styles.body)}>
            {loadError && (
              <div className={styles.errorBox} role="alert">
                <Icon name="error" size={14} />
                <span>{loadError}</span>
              </div>
            )}

            {host.bootServiceError && (
              <div className={styles.errorBox} role="alert">
                <Icon name="warning" size={14} />
                <span>{host.bootServiceError}</span>
              </div>
            )}

            {untrustedProject && (
              <div className={styles.bannerWarn} role="status">
                <div className={styles.bannerLeft}>
                  <Icon name="warning" size={14} />
                  <span>
                    <T>This project is untrusted. Workspace automations stay paused until you trust the project.</T>
                  </span>
                </div>
              </div>
            )}

            {activeTab === "schedules" ? (
              filteredAutomations.length === 0 ? (
                <div className={styles.emptySection}>
                  <div className={styles.emptyHeader}>
                    <h3 className={styles.emptyTitle}>
                      {query ? <T>No matching automations</T> : <T>Automate recurring agent workflows</T>}
                    </h3>
                    {!query && (
                      <p className={styles.emptyDesc}>
                        <T>
                          Schedules run directly on your local host or remote daemon—even when editor windows are closed
                          or after an OS reboot—using isolated Git worktrees so your working tree stays clean.
                        </T>
                      </p>
                    )}
                  </div>
                  {!query && (
                    <div className={styles.listFrame}>
                      {STARTER_TEMPLATES.map((tpl) => (
                        <button
                          key={tpl.name}
                          type="button"
                          className={styles.templateRow}
                          onClick={() => openAutomationDialog({ prefillName: tpl.name, prefillPrompt: tpl.prompt })}
                        >
                          <span className={styles.templateMain}>
                            <span className={styles.templateTitle}>{tx(tpl.name)}</span>
                            <span className={styles.templateSub}>{tx(tpl.sub)}</span>
                          </span>
                          <Icon name="plus" size={14} className={styles.templatePlus} />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className={styles.listFrame}>
                  {filteredAutomations.map((auto, index) => {
                    const isInspected = inspectedAutomation?.id === auto.id;
                    return (
                      <div
                        key={auto.id}
                        ref={(el) => {
                          if (el) rowRefs.current.set(auto.id, el);
                          else rowRefs.current.delete(auto.id);
                        }}
                        data-testid={`automation-row-${auto.id}`}
                        className={clsx(
                          styles.row,
                          styles.scheduleRow,
                          focusAutomationId === auto.id && styles.rowFocused,
                          isInspected && styles.rowSelected,
                        )}
                        onClick={(e) => {
                          if ((e.target as HTMLElement).closest("button")) return;
                          openInspector(auto.id, "overview", rowButtonRefs.current.get(auto.id));
                        }}
                        onContextMenu={(e) => showContextMenu(e, automationMenu(auto))}
                      >
                        <div className={styles.rowLeading}>
                          <span
                            className={clsx(
                              styles.statusDot,
                              isAutomationActivelyScheduled(auto) && styles.statusDotOn,
                            )}
                            title={
                              isAutomationActivelyScheduled(auto)
                                ? tx("Active")
                                : auto.enabled
                                  ? tx("Idle")
                                  : tx("Paused")
                            }
                          />
                          <Icon
                            name={agentIcon(auto.provider, providers)}
                            size={16}
                            label={providerName(auto.provider)}
                          />
                        </div>
                        <div className={styles.rowContent}>
                          <div className={styles.rowTop}>
                            <div className={styles.rowTitleLine}>
                              <button
                                ref={(el) => {
                                  if (el) rowButtonRefs.current.set(auto.id, el);
                                  else rowButtonRefs.current.delete(auto.id);
                                }}
                                type="button"
                                className={styles.rowTitleButton}
                                aria-expanded={isInspected}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openInspector(auto.id, "overview", e.currentTarget);
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                                    const next = filteredAutomations[index + (e.key === "ArrowDown" ? 1 : -1)];
                                    if (!next) return;
                                    e.preventDefault();
                                    rowButtonRefs.current.get(next.id)?.focus();
                                    if (drawerOpen) setInspectedId(next.id);
                                  }
                                }}
                              >
                                <span className={styles.rowTitle}>{auto.name}</span>
                              </button>
                              <span className={styles.rowSchedule}>{describeTrigger(auto.trigger, tx)}</span>
                              {auto.allowAgentSchedule && (
                                <span className={styles.tag}>
                                  <T>Self-scheduling</T>
                                </span>
                              )}
                              {!auto.enabled && (
                                <span className={styles.tag}>
                                  <T>Paused</T>
                                </span>
                              )}
                              {auto.unreadRuns > 0 && (
                                <button
                                  type="button"
                                  className={clsx(styles.tag, styles.tagUnread, styles.tagButton)}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openInspector(auto.id, "runs", e.currentTarget);
                                  }}
                                >
                                  {auto.unreadRuns === 1 ? tx("1 unread") : tx`${auto.unreadRuns} unread`}
                                </button>
                              )}
                            </div>
                            <div className={styles.rowActions} onClick={(e) => e.stopPropagation()}>
                              <Button
                                size="small"
                                icon="run"
                                disabled={busyId === auto.id || untrustedProject}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleRunNow(auto);
                                }}
                              >
                                <T>Run Now</T>
                              </Button>
                              <IconButton
                                icon={auto.enabled ? "pause" : "resume"}
                                title={auto.enabled ? "Pause Schedule" : "Resume Schedule"}
                                disabled={busyId === auto.id || untrustedProject}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleToggleEnabled(auto);
                                }}
                              />
                              <IconButton
                                icon="edit"
                                title="Edit Automation"
                                disabled={untrustedProject}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openAutomationDialog({ editing: auto });
                                }}
                              />
                              <IconButton
                                icon="more"
                                title="More Actions"
                                disabled={untrustedProject}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  showContextMenu(e, automationMenu(auto));
                                }}
                              />
                              <Icon name="chevron-right" size={14} className={styles.rowChevron} />
                            </div>
                          </div>
                          <div className={styles.rowPrompt} data-no-tooltip="">
                            {auto.prompt.text}
                          </div>
                          {auto.nextRunOverrideMs != null && (
                            <div
                              className={styles.overrideInline}
                              data-no-tooltip=""
                              data-testid={`automation-override-${auto.id}`}
                            >
                              <strong>
                                <T>Next run override:</T>
                              </strong>{" "}
                              {formatShortTimestamp(auto.nextRunOverrideMs)}
                              {auto.nextPromptOverride ? ` — “${auto.nextPromptOverride}”` : ""}
                            </div>
                          )}
                          {auto.pausedReason && (
                            <div className={styles.fieldHint} style={{ color: "var(--warning)" }}>
                              {auto.pausedReason}
                            </div>
                          )}
                          <div className={styles.rowMeta}>
                            <span>{providerName(auto.provider)}</span>
                            <span>·</span>
                            <span>
                              {auto.workspace.kind === "chatOnly"
                                ? tx("Chat only")
                                : auto.workspace.isolation === "worktree"
                                  ? `${basename(auto.workspace.root)} · ${tx("Worktree")}`
                                  : `${basename(auto.workspace.root)} · ${tx("Local checkout")}`}
                            </span>
                            <span>·</span>
                            <span>{auto.continuity === "sameTask" ? tx("Rolling session") : tx("Fresh session")}</span>
                            {auto.enabled && auto.nextRunMs ? (
                              <>
                                <span>·</span>
                                <span>
                                  {auto.nextRunOverrideMs != null ? <T>Next (by agent):</T> : <T>Next:</T>}{" "}
                                  {formatShortTimestamp(auto.nextRunMs)}
                                </span>
                              </>
                            ) : null}
                            {auto.maxRuns ? (
                              <>
                                <span>·</span>
                                <span>
                                  {auto.runCount}/{auto.maxRuns} <T>runs</T>
                                </span>
                              </>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : filteredRuns.length === 0 ? (
              <div className={styles.emptySection}>
                <div className={styles.emptyHeader}>
                  <h3 className={styles.emptyTitle}>
                    <T>No automation runs yet</T>
                  </h3>
                  <p className={styles.emptyDesc}>
                    <T>
                      Scheduled and manual runs appear here with diff summaries, approval badges, and one-click session
                      transcripts.
                    </T>
                  </p>
                </div>
              </div>
            ) : (
              <div className={styles.listFrame}>
                {filteredRuns.map((run) => (
                  <div
                    key={run.id}
                    data-testid={`automation-run-${run.id}`}
                    className={styles.row}
                    onClick={() => void handleOpenRun(run)}
                  >
                    <div className={styles.rowLeading}>
                      <RunStatusGlyph status={run.status} />
                    </div>
                    <div className={styles.rowContent}>
                      <div className={styles.rowTop}>
                        <div className={styles.rowTitleLine}>
                          <span className={styles.rowTitle}>
                            {run.automationName} <span className={styles.mono}>#{run.runNumber}</span>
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
                              title="Mark as Read"
                              onClick={() =>
                                void backend.markRead(run.id, null).then(() => refreshAutomations(backend))
                              }
                            />
                          )}
                          {run.taskId && (
                            <Button size="small" onClick={() => void handleOpenRun(run)}>
                              <T>Open Session</T>
                            </Button>
                          )}
                        </div>
                      </div>
                      {run.error && (
                        <div className={styles.rowPrompt} style={{ color: "var(--danger)" }}>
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
                {snapshot.runsNextCursor != null && (
                  <div className={clsx(styles.row, styles.rowCenter)}>
                    <Button size="small" onClick={() => void loadMoreRuns(backend)}>
                      <T>Show more</T>
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {drawerOpen && inspectedAutomation && (
          <AutomationInspector
            automation={inspectedAutomation}
            mode="drawer"
            activeTab={inspectorTab}
            onTabChange={setInspectorTab}
            snapshotRuns={snapshot.runs}
            backend={backend}
            providerName={providerName}
            providers={providers}
            busy={busyId === inspectedAutomation.id}
            untrustedProject={untrustedProject}
            hasPrev={inspectedIndex > 0}
            hasNext={inspectedIndex >= 0 && inspectedIndex < filteredAutomations.length - 1}
            totalCount={filteredAutomations.length}
            onPrev={() => stepInspector(-1)}
            onNext={() => stepInspector(1)}
            onClose={() => closeInspector(true)}
            onRunNow={() => void handleRunNow(inspectedAutomation)}
            onToggleEnabled={() => void handleToggleEnabled(inspectedAutomation)}
            onEdit={() => openAutomationDialog({ editing: inspectedAutomation })}
            onDuplicate={() => void handleDuplicate(inspectedAutomation)}
            onExport={() => void handleExport(inspectedAutomation)}
            onDelete={() => void handleDelete(inspectedAutomation)}
            onOpenRun={(run) => void handleOpenRun(run)}
            onMarkRunRead={(runId) => void backend.markRead(runId, null).then(() => refreshAutomations(backend))}
            onMarkAutomationRunsRead={() =>
              void backend.markRead(null, inspectedAutomation.id).then(() => refreshAutomations(backend))
            }
            popupSize={inspectorPopupSize}
            onPopupResized={setInspectorPopupSize}
            drawerWidth={effectiveDrawerWidth}
            maxDrawerWidth={maxDrawerWidth}
            onDrawerWidthChange={setDrawerWidth}
          />
        )}
      </div>

      {!wideInspector && inspectedAutomation && (
        <AutomationInspector
          automation={inspectedAutomation}
          mode="popup"
          activeTab={inspectorTab}
          onTabChange={setInspectorTab}
          snapshotRuns={snapshot.runs}
          backend={backend}
          providerName={providerName}
          providers={providers}
          busy={busyId === inspectedAutomation.id}
          untrustedProject={untrustedProject}
          hasPrev={inspectedIndex > 0}
          hasNext={inspectedIndex >= 0 && inspectedIndex < filteredAutomations.length - 1}
          totalCount={filteredAutomations.length}
          onPrev={() => stepInspector(-1)}
          onNext={() => stepInspector(1)}
          onClose={() => closeInspector(false)}
          onRunNow={() => {
            closeInspector(false);
            void handleRunNow(inspectedAutomation);
          }}
          onToggleEnabled={() => void handleToggleEnabled(inspectedAutomation)}
          onEdit={() => {
            closeInspector(false);
            openAutomationDialog({ editing: inspectedAutomation });
          }}
          onDuplicate={() => void handleDuplicate(inspectedAutomation)}
          onExport={() => {
            closeInspector(false);
            void handleExport(inspectedAutomation);
          }}
          onDelete={() => {
            closeInspector(false);
            void handleDelete(inspectedAutomation);
          }}
          onOpenRun={(run) => {
            closeInspector(false);
            void handleOpenRun(run);
          }}
          onMarkRunRead={(runId) => void backend.markRead(runId, null).then(() => refreshAutomations(backend))}
          onMarkAutomationRunsRead={() =>
            void backend.markRead(null, inspectedAutomation.id).then(() => refreshAutomations(backend))
          }
          popupSize={inspectorPopupSize}
          onPopupResized={setInspectorPopupSize}
          drawerWidth={effectiveDrawerWidth}
          maxDrawerWidth={maxDrawerWidth}
          onDrawerWidthChange={setDrawerWidth}
        />
      )}

      {activeTab === "schedules" && (
        <footer className={styles.footer}>
          <div className={clsx(styles.column, drawerOpen && styles.columnWide, styles.footerBar)}>
            <Checkbox
              checked={autoStartEnabled}
              onChange={(v) => void handleToggleAutoStart(v)}
              label="Keep automations running when OpenIDEA is closed"
            />
          </div>
        </footer>
      )}

      <Dialog
        open={importOpen}
        onClose={() => {
          setImportOpen(false);
          setImportError(null);
        }}
        title={tx("Import .automation.md")}
        width={540}
        footerStart={
          <Checkbox
            checked={importChatOnly}
            onChange={setImportChatOnly}
            label="Import as chat-only (no repository checkout)"
          />
        }
        buttons={[
          { label: "Cancel", role: "cancel" },
          {
            label: "Import Disabled",
            role: "default",
            onClick: () => void handleImport(),
          },
        ]}
      >
        <div className={styles.dialogForm}>
          {importError && (
            <div className={styles.errorBox} role="alert">
              <Icon name="error" size={14} />
              <span>{importError}</span>
            </div>
          )}
          <span className={styles.fieldHint}>
            <T>
              Paste a portable .automation.md template (YAML frontmatter + prompt). Imported schedules start paused so
              you can review them before enabling.
            </T>
          </span>
          <textarea
            aria-label={tx("Automation Markdown")}
            className={styles.codeTextarea}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder={
              '---\nversion: 1\nname: "Morning Triage"\nschedule:\n  kind: cron\n  expression: "0 9 * * MON-FRI"\n  timeZone: "local"\n---\n\nCheck open PRs and CI status.'
            }
          />
        </div>
      </Dialog>

      <Dialog
        open={exportState !== null}
        onClose={() => setExportState(null)}
        title={tx("Export .automation.md")}
        width={540}
        buttons={[
          { label: "Close", role: "cancel" },
          {
            label: "Copy Markdown",
            role: "default",
            onClick: () => {
              if (exportState) void copyText(exportState.markdown);
              setExportState(null);
            },
          },
        ]}
      >
        <div className={styles.dialogForm}>
          <textarea
            readOnly
            aria-label={tx("Exported Automation Markdown")}
            className={styles.codeTextarea}
            value={exportState?.markdown ?? ""}
          />
        </div>
      </Dialog>
    </div>
  );
}
