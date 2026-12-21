import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { isTauri, type RunConfig, type RunId } from "@/platform/ipc";
import { formatBinding, hostBinding, shortcutLabel } from "@/platform/keymap";
import { basename } from "@/platform/project";
import { setConsoleSoftWrap, useWorkflowSettings } from "@/platform/workflowSettings";
import { Icon, IconButton, SplitGroup, SplitHandle, SplitPanel, T, Tabs, type TabItem } from "@/ui";
import { SERVICES_WINDOW, type DebugSessionExtension } from "@/workbench/contributions";
import { showApplicationUpdate, useApplicationUpdates } from "./applicationUpdate";
import { ConsoleView } from "./ConsoleView";
import { openUrl, runDirectory } from "./navigate";
import { containerTarget } from "./remote";
import {
  acceptsInput,
  clearConsole,
  closeStdin,
  debugSession,
  isLive,
  rerunSession,
  runtime,
  sendStdin,
  setPendingInput,
  stopSession,
  useRun,
  type RunSession,
} from "./store";
import { isJvmRun } from "./threadDump/actions";
import { tomcatBrowserUrl, tomcatDeploymentConfigs, tomcatDeploymentUrl } from "./tomcat";
import {
  clearTomcatDeploymentLog,
  clearTomcatLog,
  pollTomcatLog,
  refreshTomcatDeployments,
  runTomcatDeploymentOp,
  setTomcatActiveTab,
  tomcatLogBuffer,
  useTomcatLogVersions,
  useTomcatSessions,
  type TomcatDeploymentItem,
  type TomcatDeploymentStatus,
  type TomcatLogKind,
  type TomcatTabId,
} from "./tomcatSession";
import { isUpdatable } from "./updatePolicies";
import styles from "./TomcatSession.module.css";

function sessionFailed(s: RunSession): boolean {
  return s.status === "failed" || (s.status === "finished" && s.exitCode !== 0 && !s.stopped);
}

function fallbackDeployments(config: RunConfig): TomcatDeploymentItem[] {
  return tomcatDeploymentConfigs(config).map((dep, index) => {
    const p = dep.params ?? {};
    const name =
      p.artifactName?.trim() ||
      p.deploymentPath?.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ||
      p.artifact?.trim() ||
      config.name;
    const rawContext = p.contextPath || (name && name !== "ROOT" ? `/${name}` : "/");
    const descriptorName =
      !rawContext || rawContext === "/" ? "ROOT" : rawContext.replace(/^\/+/, "").replace(/\//g, "#");
    return {
      index,
      name,
      deployment: p.deployment ?? "artifact",
      contextPath: rawContext,
      descriptorName,
      url: tomcatDeploymentUrl(config, dep, index),
      status: "pending",
    };
  });
}

function deploymentStatusIcon(status: TomcatDeploymentStatus): string {
  switch (status) {
    case "deployed":
      return "check";
    case "deploying":
    case "undeploying":
      return "run";
    case "failed":
      return "error";
    default:
      return "package";
  }
}

function deploymentStatusLabel(item: TomcatDeploymentItem): string {
  const base =
    item.status === "deployed"
      ? tx("Deployed")
      : item.status === "deploying"
        ? tx("Deploying…")
        : item.status === "undeploying"
          ? tx("Undeploying…")
          : item.status === "undeployed"
            ? tx("Undeployed")
            : item.status === "failed"
              ? tx("Failed")
              : tx("Pending");
  return item.durationMs !== undefined && item.status === "deployed" ? `${base} (${item.durationMs} ms)` : base;
}

export function TomcatServerTab({
  session,
  showConsoleToolbar = true,
  occurrencesScope = "run",
  onOpenDeployment,
}: {
  session: RunSession;
  showConsoleToolbar?: boolean;
  occurrencesScope?: string;
  onOpenDeployment?: () => void;
}) {
  const version = useRun((s) => s.versions[session.id] ?? 0);
  const tomcatState = useTomcatSessions((s) => s.sessions[session.id]);
  const rt = runtime(session.id);
  const softWrap = useWorkflowSettings((s) => s.console.softWrap);
  const [follow, setFollow] = useState(true);
  const [findOpen, setFindOpen] = useState(false);

  const fallbackList = useMemo(() => fallbackDeployments(session.config), [session.config]);
  const deployments = tomcatState?.deployments ?? fallbackList;
  const live = isLive(session);
  const failed = sessionFailed(session);
  const ready = tomcatState?.serverReady ?? session.httpPort !== undefined;
  const statusState = failed ? "failed" : live ? (ready ? "ready" : "starting") : "stopped";
  const statusLabel = failed
    ? tx("Failed")
    : live
      ? ready
        ? tx("Connected to server")
        : tx("Starting…")
      : session.stopped
        ? tx("Stopped")
        : tx("Finished");
  const deployedCount = deployments.filter((d) => d.status === "deployed").length;
  const serverUrl = tomcatBrowserUrl(session.config);

  if (!rt) return null;

  return (
    <div className={styles.paneShell}>
      {showConsoleToolbar && (
        <div
          className={styles.verticalToolbar}
          role="toolbar"
          aria-orientation="vertical"
          aria-label={tx("Console actions")}
        >
          <div className={styles.verticalGroup}>
            <IconButton
              icon="search"
              title="Find…"
              shortcut={formatBinding(hostBinding("Meta+F"))}
              pressed={findOpen}
              onClick={() => setFindOpen((v) => !v)}
            />
            <IconButton icon="arrow-up" title="Up the Stack Trace" action="navigate.prevOccurrence" />
            <IconButton icon="arrow-down" title="Down the Stack Trace" action="navigate.nextOccurrence" />
            <IconButton
              icon="scroll-to-end"
              title="Scroll to End"
              pressed={follow}
              onClick={() => setFollow((v) => !v)}
            />
            <IconButton
              icon="soft-wrap"
              title="Soft-Wrap"
              pressed={softWrap}
              onClick={() => void setConsoleSoftWrap(!softWrap)}
            />
            <IconButton icon="trash" title="Clear All" onClick={() => clearConsole(session.id)} />
          </div>
          <div className={styles.verticalGroup}>
            <IconButton
              icon="settings"
              title="Edit Configurations…"
              onClick={() => void executeAction("run.editConfigs", session.config.id)}
            />
          </div>
        </div>
      )}
      <div className={styles.mainColumn}>
        <div className={styles.statusBar}>
          <span className={styles.statusBadge}>
            <span className={styles.statusDot} data-state={statusState} aria-hidden />
            <span>{statusLabel}</span>
            {tomcatState?.startupMs !== undefined && live && ready && (
              <span className={styles.statusMeta}>{`(${tomcatState.startupMs} ms)`}</span>
            )}
          </span>
          <button
            type="button"
            className={styles.urlButton}
            title={tx("Open in Browser")}
            onClick={() => void openUrl(serverUrl)}
          >
            {serverUrl}
          </button>
          {deployments.length > 0 && (
            <button type="button" className={styles.deployPill} onClick={onOpenDeployment} disabled={!onOpenDeployment}>
              {tx`${deployedCount}/${deployments.length} deployed`}
            </button>
          )}
        </div>
        <ConsoleView
          model={rt.console}
          version={version}
          softWrap={softWrap}
          follow={follow}
          onFollowChange={setFollow}
          findOpen={findOpen}
          onFindOpenChange={setFindOpen}
          cwd={runDirectory(session.config.cwd)}
          module={session.config.module}
          container={containerTarget(session.config)}
          onClear={() => clearConsole(session.id)}
          occurrences={occurrencesScope}
          input={
            acceptsInput(session)
              ? {
                  pending: rt.input,
                  onChange: (text) => setPendingInput(session.id, text),
                  onSubmit: (line) => void sendStdin(session.id, line),
                  onEof: () => void closeStdin(session.id),
                }
              : undefined
          }
          aria-label={tx`${session.config.name} output`}
        />
      </div>
    </div>
  );
}

export function TomcatDeploymentTab({ session }: { session: RunSession }) {
  const tomcatState = useTomcatSessions((s) => s.sessions[session.id]);
  // The Run and Services windows can both show one session; a group id shared by both moves the other one.
  const panelId = useId();
  const fallbackList = useMemo(() => fallbackDeployments(session.config), [session.config]);
  const deployments = tomcatState?.deployments ?? fallbackList;
  const logEntries = tomcatState?.log ?? [];
  const serverReady = tomcatState?.serverReady ?? false;
  const [selectedIndex, setSelectedIndex] = useState(0);
  const live = isLive(session);
  const canChangeDeployment = live && serverReady;

  useEffect(() => {
    if (!isTauri() || (!live && !serverReady)) return;
    void refreshTomcatDeployments(session.id, session.config);
  }, [session.id, session.config, live, serverReady]);

  const selected = deployments.find((d) => d.index === selectedIndex) ?? deployments[0] ?? null;
  const anyBusy = deployments.some((d) => d.busy);
  const canDeployAll = canChangeDeployment && !anyBusy && deployments.some((d) => d.status !== "deployed");
  const canUndeployAll = canChangeDeployment && !anyBusy && deployments.some((d) => d.status === "deployed");

  const runAll = (action: "deploy" | "undeploy") => {
    const targets = deployments.filter((d) =>
      action === "deploy" ? d.status !== "deployed" && !d.busy : d.status === "deployed" && !d.busy,
    );
    for (const target of targets) {
      void runTomcatDeploymentOp(session.id, session.config, target.index, action);
    }
  };

  return (
    <div className={styles.paneShell}>
      <div
        className={styles.verticalToolbar}
        role="toolbar"
        aria-orientation="vertical"
        aria-label={tx("Deployment actions")}
      >
        <div className={styles.verticalGroup}>
          <IconButton
            icon="run"
            title="Deploy"
            disabled={!canChangeDeployment || !selected || !!selected.busy || selected.status === "deployed"}
            onClick={() => selected && void runTomcatDeploymentOp(session.id, session.config, selected.index, "deploy")}
          />
          <IconButton
            icon="rerun"
            title="Redeploy"
            disabled={!canChangeDeployment || !selected || !!selected.busy}
            onClick={() =>
              selected && void runTomcatDeploymentOp(session.id, session.config, selected.index, "redeploy")
            }
          />
          <IconButton
            icon="stop"
            title="Undeploy"
            tone="danger"
            disabled={!canChangeDeployment || !selected || !!selected.busy || selected.status === "undeployed"}
            onClick={() =>
              selected && void runTomcatDeploymentOp(session.id, session.config, selected.index, "undeploy")
            }
          />
        </div>
        <div className={styles.verticalGroup}>
          <IconButton
            icon="web"
            title="Open in Browser"
            disabled={!canChangeDeployment || !selected}
            onClick={() => selected && void openUrl(selected.url)}
          />
          <IconButton
            icon="refresh"
            title="Refresh"
            onClick={() => void refreshTomcatDeployments(session.id, session.config)}
          />
        </div>
      </div>
      <SplitGroup
        orientation="horizontal"
        id={`tomcat-deploy-${session.id}-${panelId}`}
        storageKey="openidea.tomcat.deploymentSplit"
        defaultLayout={{ artifacts: 46, log: 54 }}
        className={styles.deploymentSplit}
      >
        <SplitPanel id="artifacts" minSize="200px">
          <div className={styles.splitPane}>
            <div className={styles.paneHeader}>
              <span className={styles.paneTitle}>
                <T>Artifacts</T>
              </span>
              <div className={styles.rowActions}>
                <IconButton
                  icon="run"
                  size="small"
                  title="Deploy All"
                  disabled={!canDeployAll}
                  onClick={() => runAll("deploy")}
                />
                <IconButton
                  icon="stop"
                  size="small"
                  title="Undeploy All"
                  disabled={!canUndeployAll}
                  onClick={() => runAll("undeploy")}
                />
              </div>
            </div>
            <div className={styles.deploymentList} role="listbox" aria-label={tx("Deployments")}>
              {deployments.length === 0 ? (
                <div className={styles.emptyPane}>
                  <T>No deployments configured.</T>
                </div>
              ) : (
                deployments.map((item) => {
                  const isSelected = selected?.index === item.index;
                  return (
                    <div
                      key={item.index}
                      className={clsx(styles.deploymentRow, isSelected && styles.deploymentRowSelected)}
                      role="option"
                      aria-selected={isSelected}
                    >
                      <button
                        type="button"
                        className={styles.deploymentSelect}
                        onClick={() => setSelectedIndex(item.index)}
                      >
                        <Icon name={deploymentStatusIcon(item.status)} size={14} />
                        <span className={styles.deploymentName}>{item.name}</span>
                        <span className={styles.contextBadge}>{item.contextPath}</span>
                        <span className={styles.deploymentStatus} data-status={item.status}>
                          {deploymentStatusLabel(item)}
                        </span>
                      </button>
                      <div className={styles.rowActions}>
                        <IconButton
                          icon="rerun"
                          size="small"
                          title="Redeploy"
                          disabled={!canChangeDeployment || !!item.busy}
                          onClick={() => void runTomcatDeploymentOp(session.id, session.config, item.index, "redeploy")}
                        />
                        <IconButton
                          icon="web"
                          size="small"
                          title="Open in Browser"
                          disabled={!live}
                          onClick={() => void openUrl(item.url)}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </SplitPanel>
        <SplitHandle />
        <SplitPanel id="log" minSize="200px">
          <div className={styles.splitPane}>
            <div className={styles.paneHeader}>
              <span className={styles.paneTitle}>
                <T>Deployment log</T>
              </span>
              <IconButton
                icon="trash"
                size="small"
                title="Clear All"
                disabled={logEntries.length === 0}
                onClick={() => clearTomcatDeploymentLog(session.id)}
              />
            </div>
            <div className={styles.deploymentLogList} role="log" aria-label={tx("Deployment log")}>
              {logEntries.length === 0 ? (
                <div className={styles.emptyPane}>
                  <T>No deployment events yet.</T>
                </div>
              ) : (
                logEntries.map((entry) => (
                  <div key={entry.id} className={styles.logLine}>
                    <span className={styles.logTime}>{entry.time}</span>
                    <span className={styles.logText} data-level={entry.level}>
                      {entry.text}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}

export function TomcatLogTab({ session, logKind }: { session: RunSession; logKind: TomcatLogKind }) {
  const generation = useTomcatSessions((s) => s.sessions[session.id]?.generation ?? 0);
  const versionKey = `${session.id}:${generation}:${logKind}`;
  const version = useTomcatLogVersions((s) => s.versions[versionKey] ?? 0);
  const softWrap = useWorkflowSettings((s) => s.console.softWrap);
  const [follow, setFollow] = useState(true);
  const [findOpen, setFindOpen] = useState(false);
  const live = isLive(session);
  const buf = tomcatLogBuffer(session.id, generation, logKind);

  useEffect(() => {
    void pollTomcatLog(session.id, generation, session.config, logKind);
    if (!live) return;
    const timer = setInterval(() => {
      void pollTomcatLog(session.id, generation, session.config, logKind);
    }, 600);
    return () => clearInterval(timer);
  }, [session.id, generation, session.config, logKind, live, session.status]);

  const waitingText =
    logKind === "catalina" ? tx("Waiting for Tomcat Catalina log…") : tx("Waiting for Tomcat Localhost log…");

  return (
    <div className={styles.paneShell}>
      <div className={styles.verticalToolbar} role="toolbar" aria-orientation="vertical" aria-label={tx("Log actions")}>
        <div className={styles.verticalGroup}>
          <IconButton
            icon="search"
            title="Find…"
            shortcut={formatBinding(hostBinding("Meta+F"))}
            pressed={findOpen}
            onClick={() => setFindOpen((v) => !v)}
          />
          <IconButton
            icon="scroll-to-end"
            title="Scroll to End"
            pressed={follow}
            onClick={() => setFollow((v) => !v)}
          />
          <IconButton
            icon="soft-wrap"
            title="Soft-Wrap"
            pressed={softWrap}
            onClick={() => void setConsoleSoftWrap(!softWrap)}
          />
          <IconButton
            icon="refresh"
            title="Refresh"
            onClick={() => void pollTomcatLog(session.id, generation, session.config, logKind)}
          />
          <IconButton icon="trash" title="Clear All" onClick={() => clearTomcatLog(session.id, generation, logKind)} />
        </div>
      </div>
      <div className={styles.mainColumn}>
        <div className={styles.logFileHeader}>
          <span className={styles.logFileName}>{buf.file ? basename(buf.file) : waitingText}</span>
          {buf.lastError && <span className={styles.errorText}>{buf.lastError}</span>}
        </div>
        <ConsoleView
          model={buf.model}
          version={version}
          softWrap={softWrap}
          follow={follow}
          onFollowChange={setFollow}
          findOpen={findOpen}
          onFindOpenChange={setFindOpen}
          cwd={runDirectory(session.config.cwd)}
          module={session.config.module}
          container={containerTarget(session.config)}
          onClear={() => clearTomcatLog(session.id, generation, logKind)}
          aria-label={logKind === "catalina" ? tx("Tomcat Catalina Log") : tx("Tomcat Localhost Log")}
        />
      </div>
    </div>
  );
}

const TOMCAT_TAB_ITEMS: TabItem[] = [
  { id: "server", label: "Server" },
  { id: "deployment", label: "Deployment" },
  { id: "localhost", label: "Tomcat Localhost Log" },
  { id: "catalina", label: "Tomcat Catalina Log" },
];

export function TomcatSessionPanel({
  session,
  showLifecycle = true,
}: {
  session: RunSession;
  showLifecycle?: boolean;
}) {
  const updating = useApplicationUpdates((s) => s.ids.has(session.id));
  const tomcatState = useTomcatSessions((s) => s.sessions[session.id]);
  const [fallbackTab, setFallbackTab] = useState<TomcatTabId>("server");
  const activeTab = tomcatState?.activeTab ?? fallbackTab;
  const selectTab = (id: TomcatTabId) => {
    if (tomcatState) setTomcatActiveTab(session.id, id);
    else setFallbackTab(id);
  };
  const running = isLive(session);
  const canUpdateApplication = isUpdatable(session.config);
  const canDumpThreads = isJvmRun(session.config);

  // In the tab row, after the tabs, as IDEA puts a run tab's toolbar beside its content tabs.
  const lifecycle = showLifecycle && (
    <div
      className={styles.lifecycleToolbar}
      role="toolbar"
      aria-orientation="horizontal"
      aria-label={tx("Run actions")}
    >
      <div className={styles.toolbarGroup}>
        <IconButton
          icon="rerun"
          title="Rerun"
          shortcut={shortcutLabel("run.rerun")}
          onClick={() => rerunSession(session.id)}
        />
        <IconButton
          icon="stop"
          title={session.status === "stopping" ? tx`Stopping… (click to kill)` : "Stop"}
          tone={running ? "danger" : "default"}
          disabled={!running}
          onClick={() => void stopSession(session.id)}
        />
        <IconButton
          icon="debug"
          title="Debug"
          shortcut={shortcutLabel("run.debug")}
          onClick={() => void debugSession(session.id)}
        />
        {canUpdateApplication && (
          <IconButton
            icon="refresh"
            title="Update Application"
            shortcut={shortcutLabel("run.updateApplication")}
            disabled={session.status !== "running" || updating}
            onClick={(e) => showApplicationUpdate(session.id, e.currentTarget)}
          />
        )}
        {canDumpThreads && (
          <IconButton
            icon="thread-dump"
            title="Dump Threads"
            action="run.dumpThreads"
            actionArg={session.id}
            disabled={session.status !== "running"}
          />
        )}
        <IconButton
          icon="web"
          title="Open in Browser"
          disabled={!running}
          onClick={() => void openUrl(tomcatBrowserUrl(session.config))}
        />
      </div>
      <div className={styles.toolbarGroup}>
        <IconButton
          icon="settings"
          title="Edit Configurations…"
          onClick={() => void executeAction("run.editConfigs", session.config.id)}
        />
      </div>
    </div>
  );

  return (
    <div className={styles.root}>
      <Tabs
        variant="compact"
        className={styles.subTabs}
        aria-label="Tomcat views"
        panelIdPrefix={`openidea-tomcat-${session.id}`}
        items={TOMCAT_TAB_ITEMS}
        activeId={activeTab}
        onSelect={(id) => selectTab(id as TomcatTabId)}
        trailing={lifecycle || undefined}
      />
      <div
        className={styles.tabBody}
        role="tabpanel"
        id={`openidea-tomcat-${session.id}-panel-${activeTab}`}
        aria-labelledby={`openidea-tomcat-${session.id}-tab-${activeTab}`}
      >
        {activeTab === "server" ? (
          <TomcatServerTab
            session={session}
            occurrencesScope={showLifecycle ? "run" : SERVICES_WINDOW}
            onOpenDeployment={() => selectTab("deployment")}
          />
        ) : activeTab === "deployment" ? (
          <TomcatDeploymentTab session={session} />
        ) : (
          <TomcatLogTab session={session} logKind={activeTab} />
        )}
      </div>
    </div>
  );
}

function useBackingTomcatSession(config: RunConfig, processId: RunId | null): RunSession {
  const sessions = useRun((s) => s.sessions);
  return useMemo(() => {
    const byProcess = processId !== null ? sessions.find((s) => s.runId === processId) : undefined;
    if (byProcess) return byProcess;
    const byConfig = [...sessions].reverse().find((s) => s.config.id === config.id && s.config.kind === "tomcat");
    if (byConfig) return byConfig;
    return {
      id: `debug:${config.id}`,
      config,
      runId: processId,
      status: "running",
      exitCode: null,
      startedAt: 0,
      endedAt: null,
      stdinClosed: false,
    };
  }, [sessions, config, processId]);
}

function TomcatDebugServerTab({
  config,
  processId,
  fallback,
}: {
  config: RunConfig;
  processId: RunId | null;
  fallback?: ReactNode;
}) {
  const session = useBackingTomcatSession(config, processId);
  useRun((s) => s.versions[session.id] ?? 0);
  if (!runtime(session.id)) return <>{fallback ?? null}</>;
  return <TomcatServerTab session={session} occurrencesScope={SERVICES_WINDOW} />;
}

function TomcatDebugDeploymentTab({ config, processId }: { config: RunConfig; processId: RunId | null }) {
  const session = useBackingTomcatSession(config, processId);
  return <TomcatDeploymentTab session={session} />;
}

function TomcatDebugLogTab({
  config,
  processId,
  logKind,
}: {
  config: RunConfig;
  processId: RunId | null;
  logKind: TomcatLogKind;
}) {
  const session = useBackingTomcatSession(config, processId);
  return <TomcatLogTab session={session} logKind={logKind} />;
}

export function tomcatDebugExtension(config: RunConfig, processId: RunId | null): DebugSessionExtension {
  return {
    consoleLabel: "Server",
    consolePane: (fallback?: ReactNode) => (
      <TomcatDebugServerTab config={config} processId={processId} fallback={fallback} />
    ),
    extraTabs: [
      {
        id: "tomcat-deployment",
        label: "Deployment",
        render: () => <TomcatDebugDeploymentTab config={config} processId={processId} />,
      },
      {
        id: "tomcat-localhost",
        label: "Tomcat Localhost Log",
        render: () => <TomcatDebugLogTab config={config} processId={processId} logKind="localhost" />,
      },
      {
        id: "tomcat-catalina",
        label: "Tomcat Catalina Log",
        render: () => <TomcatDebugLogTab config={config} processId={processId} logKind="catalina" />,
      },
    ],
  };
}
