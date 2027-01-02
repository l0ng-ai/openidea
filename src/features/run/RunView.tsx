import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type { GroupImperativeHandle, Layout } from "react-resizable-panels";
import { call, commands, isTauri, type RunConfig } from "@/platform/ipc";
import type { RunTargetValid } from "@/platform/remoteSettings";
import { setConsoleSoftWrap, useAgentRunSettings, useWorkflowSettings } from "@/platform/workflowSettings";
import {
  EmptyState,
  Icon,
  IconButton,
  Menu,
  type MenuItem,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  type TabItem,
  T,
  showContextMenu,
} from "@/ui";
import { executeAction } from "@/platform/actions";
import { formatBinding, hostBinding, shortcutLabel } from "@/platform/keymap";
import { CONSOLE_LEVELS, ConsoleModel } from "./console";
import { ConsoleView } from "./ConsoleView";
import { TerminalConsole } from "./TerminalConsole";
import { compileOutputFilters } from "@/platform/outputFilters";
import { toolOutputFilters } from "./externalTools";
import { runDirectory } from "./navigate";
import { containerTarget, remoteLabel } from "./remote";
import {
  acceptsInput,
  baseConfigOf,
  canRunSelectedTests,
  canUpdateSnapshots,
  clearConsole,
  closeStdin,
  debugSession,
  failedTests,
  rerunFailed,
  rerunSession,
  resizeTerminal,
  runSelectedTests,
  toggleRerunAutomatically,
  runtime,
  sendStdin,
  setPendingInput,
  stopSession,
  updateSnapshots,
  useRun,
  writeTerminal,
  type RunSession,
  isLive,
  pinSession,
} from "./store";
import { toggleAutoRerun } from "./autoRerun";
import { runWithExecutor } from "./executors";
import { rerunFailedConfigs } from "./testing/rerun";
import { formatDuration, frameworkFor } from "./testing";
import { testConsole } from "./testConsole";
import { TestStatusBar, TestTreeView } from "./TestTreeView";
import { useStackTraces, type StackTraceTab } from "./stackTrace";
import { StackTracePanel } from "./StackTraceViews";
import { ThreadDumpPanel } from "./threadDump/ThreadDumpPanel";
import { isJvmRun } from "./threadDump/actions";
import { isDotnetRun } from "./dotnetDiagnostics/actions";
import { CountersPanel, GcHeapPanel } from "./dotnetDiagnostics/DotnetDiagnosticsPanels";
import { ImportedTestsPanel } from "./ImportedTestsPanel";
import { closeRunTab, runTabMenu } from "./runTabs";
import { showApplicationUpdate, useApplicationUpdates } from "./applicationUpdate";
import { isUpdatable } from "./updatePolicies";
import { useFlutterRunApps } from "@/workbench/flutterRunApps";
import { canHotReload, hotReload, hotRestart, supportsHotReload } from "./flutterHotReload";
import { configIcon, configLabel } from "./configs";
import { agentName } from "./agentConfig";
import { archivedAgentSessions, closeAgentArchive } from "./agentRuns";
import styles from "./Run.module.css";
import { tx } from "@/platform/i18n";
import type { LogLevel } from "@/ui/logColors";
import {
  SERVICES_WINDOW,
  parsePluginLogFiles,
  pluginOwnerFromConfig,
  runExecutors,
  usePaneShown,
  useRunExecutors,
} from "@/workbench/contributions";
import { ContributedToolbar } from "@/workbench/ContributedToolbar";
import { TomcatSessionPanel } from "./TomcatSessionPanel";

const TEST_SPLIT_DEFAULTS = {
  horizontal: { tests: 34, console: 66 },
  vertical: { tests: 48, console: 52 },
};

function failed(s: RunSession): boolean {
  if (s.stopped) return false;
  return (
    s.status === "failed" ||
    s.startupState === "failed" ||
    (s.status === "finished" && s.exitCode !== null && s.exitCode !== 0)
  );
}

/**
 * Tab icon, IDEA's three states: the red error badge for a failed startup or exit,
 * the green execution arrow while the process is alive, and once the process ended
 * the run configuration's own icon (Services keeps the same model, see services.tsx).
 */
export function sessionIcon(s: RunSession): string {
  if (failed(s)) return "error";
  if (isLive(s)) return s.config.isTest ? "check" : "run";
  // Ended (exit or stop): the configuration's own icon — the green arrow stays "still running".
  return configIcon(s.config);
}

export function SessionPanel({
  session,
  showLifecycle = true,
}: {
  session: RunSession;
  /** False in the Services detail: the window's own toolbar already offers Run/Debug/Stop for the selection. */
  showLifecycle?: boolean;
}) {
  if (session.config.kind === "tomcat") {
    return <TomcatSessionPanel session={session} showLifecycle={showLifecycle} />;
  }
  return <DefaultSessionPanel session={session} showLifecycle={showLifecycle} />;
}

function DefaultSessionPanel({ session, showLifecycle = true }: { session: RunSession; showLifecycle?: boolean }) {
  const updating = useApplicationUpdates((s) => s.ids.has(session.id));
  const version = useRun((s) => s.versions[session.id] ?? 0);
  const rt = runtime(session.id);
  const testsVersion = rt?.tests?.version ?? 0;
  const [follow, setFollow] = useState(true);
  // Settings › Console › Use soft wraps is shared by every run tab, so the toolbar toggle
  // writes it instead of keeping a per-tab override that a tab switch would drop.
  const softWrap = useWorkflowSettings((s) => s.console.softWrap);
  const [selectedTest, setSelectedTest] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [levels, setLevels] = useState<ReadonlySet<LogLevel>>(() => new Set(CONSOLE_LEVELS));
  const [levelFilterOpen, setLevelFilterOpen] = useState(false);
  const levelFilterButton = useRef<HTMLButtonElement>(null);
  const toggleLevel = (level: LogLevel) =>
    setLevels((current) => {
      const next = new Set(current);
      if (next.has(level)) next.delete(level);
      else next.add(level);
      return next;
    });
  const [logTabBySession, setLogTabBySession] = useState<{ sessionId: RunSession["id"]; tab: string }>({
    sessionId: session.id,
    tab: "console",
  });
  const selectedLogTab = logTabBySession.sessionId === session.id ? logTabBySession.tab : "console";
  const setSelectedLogTab = (tab: string) => setLogTabBySession({ sessionId: session.id, tab });
  const body = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [compactToolbar, setCompactToolbar] = useState(false);
  const [stackedTests, setStackedTests] = useState(false);
  const testSplit = useRef<GroupImperativeHandle>(null);
  const testLayouts = useRef<Record<keyof typeof TEST_SPLIT_DEFAULTS, Layout>>({ ...TEST_SPLIT_DEFAULTS });
  const testOrientation = stackedTests ? "vertical" : "horizontal";
  const hasRuntime = !!rt;
  const hasTests = !!rt?.tests;
  const canUpdateApplication = isUpdatable(session.config);
  const hasFlutterActions = supportsHotReload(session.config);
  const reloadable = canHotReload(session, useFlutterRunApps());
  const canDumpThreads = isJvmRun(session.config);
  const hasDotnetDiagnostics = isDotnetRun(session.config);
  // Eight standard buttons with group spacing and insets, then 24 px plus gap per extra button
  // (Rerun Failed Tests in a test run, else Up / Down the Stack Trace, which overflow with the toggles).
  const fullToolbarWidth =
    228 +
    26 *
      ((hasTests ? 1 : 2) +
        Number(canUpdateApplication) +
        Number(canDumpThreads) +
        2 * Number(hasDotnetDiagnostics) +
        2 * Number(hasFlutterActions));
  useLayoutEffect(() => {
    const pane = body.current;
    if (!hasRuntime || !pane || (!showLifecycle && !hasTests)) return;
    const measure = () => {
      const width = pane.clientWidth;
      if (showLifecycle) setCompactToolbar(width < fullToolbarWidth);
      if (hasTests) setStackedTests(width < 560);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(measure);
    resize.observe(pane);
    return () => resize.disconnect();
  }, [hasRuntime, hasTests, showLifecycle, fullToolbarWidth]);
  useLayoutEffect(() => {
    if (hasTests) testSplit.current?.setLayout(testLayouts.current[testOrientation]);
  }, [hasTests, testOrientation]);
  const running = isLive(session);
  const testsRunning = testsRun(session, rt?.tests) === "running";
  const cwd = runDirectory(session.config.cwd);
  const container = containerTarget(session.config);
  const filterPatterns = useWorkflowSettings((s) => toolOutputFilters(session.config, s.externalTools));
  const filters = useMemo(() => filterPatterns && compileOutputFilters(filterPatterns), [filterPatterns]);
  const baseConfig = useRun(() => baseConfigOf(session));
  // IDEA's test tree offers the configuration's other executors (Run with Coverage, Profile…).
  const executorMap = useRunExecutors((s) => s.executors);
  const testExecutors = useMemo(
    () => runExecutors(executorMap).filter((e) => e.supports(baseConfig)),
    [executorMap, baseConfig],
  );
  // Test results mutate in place; their own version refreshes the selection.
  const failedSelection = useMemo(
    () => (running ? [] : rerunFailedConfigs(baseConfig, failedTests(session.id))),
    [running, baseConfig, session.id, testsVersion], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [resolvedSelection, setResolvedSelection] = useState<{
    request: Promise<RunConfig[]>;
    supported: boolean;
  } | null>(null);
  useEffect(() => {
    let current = true;
    if (failedSelection instanceof Promise) {
      void failedSelection.then((configs) => {
        if (current) setResolvedSelection({ request: failedSelection, supported: configs.length > 0 });
      });
    }
    return () => {
      current = false;
    };
  }, [failedSelection]);
  const canRerunFailed =
    failedSelection instanceof Promise
      ? resolvedSelection?.request === failedSelection && resolvedSelection.supported
      : failedSelection.length > 0;

  // Selecting a test or a group with captured output shows just that output (like IDEA).
  // Its own revision changes only when the test or a descendant changes, not on unrelated results.
  const selectedNode = selectedTest ? rt?.tests?.get(selectedTest) : undefined;
  const selectedRevision = selectedTest ? (rt?.tests?.revision(selectedTest) ?? 0) : 0;
  const testModel = useMemo(() => {
    const node = selectedTest ? rt?.tests?.get(selectedTest) : undefined;
    const model = node && testConsole([node]);
    return model?.size ? model : null;
  }, [selectedTest, rt, selectedNode, selectedRevision]); // eslint-disable-line react-hooks/exhaustive-deps

  const logFiles = useMemo(() => parsePluginLogFiles(session.config), [session.config]);
  const logOwner = useMemo(() => pluginOwnerFromConfig(session.config), [session.config]);

  if (!rt) return null;
  const overflowConsoleToggles = showLifecycle && compactToolbar && !rt.terminal;
  const consoleToggles = [
    { label: "Scroll to End", icon: "scroll-to-end", checked: follow, run: () => setFollow((v) => !v) },
    { label: "Soft-Wrap", icon: "soft-wrap", checked: softWrap, run: () => void setConsoleSoftWrap(!softWrap) },
  ];
  // IDEA's console toolbar names Previous / Next Occurrence after what they step through here.
  const stackTraceActions = rt.tests
    ? []
    : [
        { label: "Up the Stack Trace", icon: "arrow-up", action: "navigate.prevOccurrence" },
        { label: "Down the Stack Trace", icon: "arrow-down", action: "navigate.nextOccurrence" },
      ];
  const moreItems: MenuItem[] = [{ kind: "action", action: "run.editConfigs", arg: session.config.id }];
  if (overflowConsoleToggles) {
    moreItems.unshift(...stackTraceActions.map((a) => ({ kind: "action" as const, ...a })), ...consoleToggles, {
      kind: "separator",
    });
  }
  const stopButton = (
    <IconButton
      icon="stop"
      title={session.status === "stopping" ? tx`Stopping… (click to kill)` : "Stop"}
      tone={running ? "danger" : "default"}
      disabled={!running}
      onClick={() => void stopSession(session.id)}
    />
  );

  const activeLogFile =
    selectedLogTab !== "console" && logOwner ? (logFiles.find((f) => f.id === selectedLogTab) ?? null) : null;

  const consoleColumn = (
    <div className={styles.consoleColumn}>
      {logOwner && logFiles.length > 0 && (
        <Tabs
          variant="compact"
          aria-label={tx("Console")}
          items={[
            { id: "console", label: tx("Console") },
            ...logFiles.map((f) => ({ id: f.id, label: f.title, verbatim: true })),
          ]}
          activeId={activeLogFile ? activeLogFile.id : "console"}
          onSelect={setSelectedLogTab}
        />
      )}
      {activeLogFile && logOwner ? (
        <PluginLogTailPane
          key={`${session.id}:${activeLogFile.id}:${activeLogFile.path}`}
          pluginId={logOwner}
          path={activeLogFile.path}
          title={activeLogFile.title}
          running={running}
          softWrap={softWrap}
          follow={follow}
          onFollowChange={setFollow}
          findOpen={findOpen}
          onFindOpenChange={setFindOpen}
          cwd={cwd}
          module={session.config.module}
          container={container}
        />
      ) : (
        <>
          {rt.tests && <TestStatusBar results={rt.tests} version={testsVersion} running={testsRunning} />}
          {rt.console.dropped > 0 && !testModel && (
            <div
              className={styles.notice}
            >{tx`${rt.console.dropped.toLocaleString()} earlier lines were discarded`}</div>
          )}
          {testModel && (
            <div className={styles.notice}>
              <button type="button" className={styles.noticeLink} onClick={() => setSelectedTest(null)}>
                <T>Show all output</T>
              </button>
              {selectedTest && canUpdateSnapshots(session.id, [selectedTest]) && (
                <button
                  type="button"
                  className={styles.noticeLink}
                  onClick={() => void updateSnapshots(session.id, [selectedTest])}
                >
                  <T>Update Snapshot</T>
                </button>
              )}
            </div>
          )}
          {rt.terminal && !testModel ? (
            <TerminalConsole
              output={rt.terminal}
              cwd={cwd}
              onData={(data) => writeTerminal(session.id, data)}
              onResize={(cols, rows) => resizeTerminal(session.id, cols, rows)}
              aria-label={tx`${session.config.name} terminal`}
            />
          ) : (
            <ConsoleView
              model={testModel ?? rt.console}
              version={version}
              softWrap={softWrap}
              follow={testModel ? false : follow}
              onFollowChange={setFollow}
              findOpen={findOpen}
              onFindOpenChange={setFindOpen}
              cwd={cwd}
              module={session.config.module}
              container={container}
              onClear={() => clearConsole(session.id)}
              // A test run's Previous / Next Occurrence go through its failed tests.
              occurrences={rt.tests ? undefined : showLifecycle ? "run" : SERVICES_WINDOW}
              levels={levels}
              filters={filters}
              input={
                !testModel && acceptsInput(session)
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
          )}
        </>
      )}
    </div>
  );

  return (
    <div className={clsx(styles.session, showLifecycle && styles.topToolbarSession)}>
      <div
        className={styles.toolbar}
        role="toolbar"
        aria-orientation={showLifecycle ? "horizontal" : "vertical"}
        aria-label={tx("Run actions")}
      >
        {showLifecycle && (
          <div className={styles.toolbarGroup}>
            <IconButton
              icon="rerun"
              title="Rerun"
              shortcut={shortcutLabel("run.rerun")}
              onClick={() => rerunSession(session.id)}
            />
            {!hasFlutterActions && stopButton}
            {/* Switch the launch mode: the same configuration started under the debugger. */}
            <IconButton
              icon="debug"
              title="Debug"
              shortcut={shortcutLabel("run.debug")}
              onClick={() => void debugSession(session.id)}
            />
            {rt.tests && (
              <IconButton
                icon="rerun"
                tone="danger"
                title="Rerun Failed Tests"
                shortcut={shortcutLabel("run.rerunFailed")}
                disabled={!canRerunFailed}
                onClick={() => void rerunFailed(session.id)}
              />
            )}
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
            {hasDotnetDiagnostics && (
              <>
                <IconButton
                  icon="counters"
                  title="Show .NET Counters"
                  action="run.dotnetCounters"
                  actionArg={session.id}
                  disabled={session.status !== "running"}
                />
                <IconButton
                  icon="heap-snapshot"
                  title="Capture .NET Heap Snapshot"
                  action="run.dotnetHeapSnapshot"
                  actionArg={session.id}
                  disabled={session.status !== "running"}
                />
              </>
            )}
            {hasFlutterActions && (
              <>
                {stopButton}
                <IconButton
                  icon="hot-reload"
                  title="Hot Reload"
                  shortcut={shortcutLabel("run.flutterHotReload")}
                  disabled={!reloadable}
                  onClick={() => hotReload(session.id)}
                />
                <IconButton
                  icon="refresh"
                  title="Hot Restart"
                  shortcut={shortcutLabel("run.flutterHotRestart")}
                  disabled={!reloadable}
                  onClick={() => hotRestart(session.id)}
                />
              </>
            )}
          </div>
        )}
        <div className={styles.toolbarGroup}>
          {!rt.terminal && (
            <>
              <IconButton
                icon="search"
                title="Find…"
                shortcut={formatBinding(hostBinding("Meta+F"))}
                pressed={findOpen}
                onClick={() => setFindOpen((v) => !v)}
              />
              <IconButton
                ref={levelFilterButton}
                icon="filter"
                title="Filter Levels"
                pressed={levels.size < CONSOLE_LEVELS.length}
                aria-haspopup="menu"
                aria-expanded={levelFilterOpen}
                onClick={() => setLevelFilterOpen((open) => !open)}
              />
              <Menu
                open={levelFilterOpen}
                anchor={levelFilterButton}
                aria-label="Filter Levels"
                placement="bottom-start"
                items={CONSOLE_LEVELS.map((level) => ({
                  label:
                    level === "error"
                      ? "Error"
                      : level === "warn"
                        ? "Warning"
                        : level === "info"
                          ? "Info"
                          : level === "debug"
                            ? "Debug"
                            : "Trace",
                  checked: levels.has(level),
                  keepOpen: true,
                  run: () => toggleLevel(level),
                }))}
                onClose={() => setLevelFilterOpen(false)}
              />
              {!overflowConsoleToggles && (
                <>
                  {stackTraceActions.map(({ label, icon, action }) => (
                    <IconButton key={label} icon={icon} title={label} action={action} />
                  ))}
                  {consoleToggles.map(({ label, icon, checked, run }) => (
                    <IconButton key={label} icon={icon} title={label} pressed={checked} onClick={run} />
                  ))}
                </>
              )}
            </>
          )}
          <IconButton icon="trash" title="Clear All" onClick={() => clearConsole(session.id)} />
          <ContributedToolbar
            slot="runConsole.toolbar"
            whenContext={{
              runConfigKind: session.config.kind,
              runConfigId: session.config.id,
              runActive: running,
              runDebug: false,
            }}
            defaultArg={JSON.stringify({
              id: session.runId !== null ? String(session.runId) : session.id,
              configId: session.config.id,
              kind: session.config.kind,
              running,
              debug: false,
            })}
          />
        </div>
        <div className={styles.toolbarGroup}>
          {showLifecycle ? (
            <>
              <IconButton
                ref={moreButton}
                icon="more-horizontal"
                title="More Actions"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen((open) => !open)}
              />
              <Menu
                open={moreOpen}
                anchor={moreButton}
                aria-label="More Actions"
                placement="bottom-end"
                items={moreItems}
                onClose={() => setMoreOpen(false)}
              />
            </>
          ) : (
            <IconButton
              icon="settings"
              title="Edit Configurations…"
              onClick={() => void executeAction("run.editConfigs", session.config.id)}
            />
          )}
        </div>
      </div>
      <div ref={body} className={styles.sessionBody}>
        {rt.tests ? (
          <SplitGroup
            orientation={testOrientation}
            id={`run-tests-${session.id}`}
            className={styles.testSplit}
            groupRef={testSplit}
            defaultLayout={TEST_SPLIT_DEFAULTS[testOrientation]}
            onLayoutChanged={(layout, meta) => {
              if (meta.isUserInteraction) testLayouts.current[testOrientation] = meta.requestedLayout ?? layout;
            }}
          >
            <SplitPanel id="tests" minSize={stackedTests ? "28%" : "140px"}>
              <TestTreeView
                results={rt.tests}
                version={testsVersion}
                cwd={cwd}
                module={session.config.module}
                container={container}
                goPackages={!rt.pluginTests && frameworkFor(session.config) === "go"}
                running={testsRunning}
                name={session.config.name}
                selected={selectedTest}
                onSelect={setSelectedTest}
                canUpdateSnapshots={(ids) => canUpdateSnapshots(session.id, ids)}
                onUpdateSnapshots={(ids) => void updateSnapshots(session.id, ids)}
                canRunTests={(ids) => canRunSelectedTests(session.id, ids)}
                executors={testExecutors}
                onRunTests={(ids, debug, executor) =>
                  void runSelectedTests(
                    session.id,
                    ids,
                    debug,
                    executor ? (config, base) => runWithExecutor(config, executor, base) : undefined,
                  )
                }
                rerunAutomatically={
                  frameworkFor(session.config) === "js"
                    ? { on: !!session.watching && running, toggle: () => toggleRerunAutomatically(session.id) }
                    : { on: !!session.autoRerun, toggle: () => toggleAutoRerun(session.id), delayed: true }
                }
              />
            </SplitPanel>
            <SplitHandle />
            <SplitPanel id="console" minSize={stackedTests ? "28%" : "200px"}>
              {consoleColumn}
            </SplitPanel>
          </SplitGroup>
        ) : (
          consoleColumn
        )}
      </div>
    </div>
  );
}

/**
 * Whether a session's tests still run: a watch run's are done at the end of each cycle, like a
 * finished run (status, Sort by Duration, Select First Failed).
 */
export function testsRun(session: RunSession, tests: { finished: boolean } | null | undefined): "running" | "done" {
  return isLive(session) && !(session.watching && tests?.finished) ? "running" : "done";
}

function sessionItems(
  sessions: readonly RunSession[],
  targets: readonly RunTargetValid[],
  configs: readonly RunConfig[],
): TabItem[] {
  return sessions.map((s) => {
    const label = remoteLabel({ ...s.config, name: configLabel(s.config, configs) }, targets);
    const outcome =
      s.status === "finished"
        ? tx`Finished in ${formatDuration((s.endedAt ?? s.startedAt) - s.startedAt)}, exit code ${s.exitCode ?? "?"}`
        : undefined;
    return {
      id: s.id,
      label,
      text: label,
      verbatim: true,
      icon: sessionIcon(s),
      color: failed(s) ? "var(--danger)" : undefined,
      // An agent's command that ended, however it ended.
      dimmed: agentName(s.config) !== null && !isLive(s),
      closable: true,
      pinned: s.pinned,
      tooltip: outcome ? `${label} · ${outcome}` : label,
    };
  });
}

/** The selected tab: a run session or an analyzed stack trace (IDEA shows both in Run). */
function currentTab(
  sessions: readonly RunSession[],
  traces: readonly StackTraceTab[],
  active: string | null,
): { session: RunSession } | { trace: StackTraceTab } | null {
  const session = sessions.find((s) => s.id === active);
  if (session) return { session };
  const trace = traces.find((t) => t.id === active);
  if (trace) return { trace };
  if (sessions.length) return { session: sessions[sessions.length - 1]! };
  return traces.length ? { trace: traces[traces.length - 1]! } : null;
}

/** Session (and stack trace) tabs in the tool window header. */
export function RunTabs() {
  const configs = useRun((s) => s.configs);
  const sessions = useRun((s) => s.sessions);
  const traces = useStackTraces((s) => s.tabs);
  const runTargets = useWorkflowSettings((s) => s.runTargets);
  const active = useRun((s) => s.activeSession);
  const { tabLimit } = useAgentRunSettings();
  const current = currentTab(sessions, traces, active);
  if (!current) return null;
  const archived = archivedAgentSessions(sessions, tabLimit);
  const shown = archived.length ? sessions.filter((s) => !archived.includes(s)) : sessions;
  const items: TabItem[] = [
    ...sessionItems(shown, runTargets, configs),
    ...traces.map((t) => ({ id: t.id, label: t.title, text: t.title, closable: true, tooltip: t.title })),
  ];
  const activeId = "session" in current ? current.session.id : current.trace.id;
  return (
    <Tabs
      variant="compact"
      layout="fit"
      className={styles.tabs}
      aria-label="Run sessions"
      items={items}
      activeId={activeId}
      onSelect={(id) => useRun.setState({ activeSession: id })}
      onClose={(id) => void closeRunTab(id)}
      onTogglePin={(id) => {
        const s = sessions.find((x) => x.id === id);
        if (s) pinSession(s.id, !s.pinned);
      }}
      onContextMenu={(id, e) => {
        e.preventDefault();
        showContextMenu(e, runTabMenu(id), { owner: e.currentTarget });
      }}
      panelIdPrefix="openidea-run"
      trailing={archived.length > 0 && <AgentArchive sessions={archived} activeId={activeId} />}
    />
  );
}

/** The folder of archived agent tabs at the end of the strip, with their number. */
function AgentArchive({ sessions, activeId }: { sessions: RunSession[]; activeId: string }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const holdsActive = sessions.some((s) => s.id === activeId);
  const count = sessions.length;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={styles.agentArchive}
        data-active={holdsActive || undefined}
        aria-label={tx`Archived agent tabs: ${count}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="folder" size={14} />
        <span className={styles.agentArchiveCount}>{tx`Archived (${count})`}</span>
      </button>
      <Menu
        open={open}
        anchor={anchor}
        onClose={() => setOpen(false)}
        aria-label="Archived agent tabs"
        items={[
          ...sessions.map((s) => ({
            id: s.id,
            label: s.config.name,
            verbatim: true,
            icon: sessionIcon(s),
            checked: s.id === activeId,
            run: () => useRun.setState({ activeSession: s.id }),
          })),
          { kind: "separator" as const },
          { label: "Close All Archived Tabs", run: () => closeAgentArchive() },
        ]}
      />
    </>
  );
}

export function RunView() {
  const sessions = useRun((s) => s.sessions);
  const traces = useStackTraces((s) => s.tabs);
  const active = useRun((s) => s.activeSession);
  const current = currentTab(sessions, traces, active);

  if (!current) {
    // IDEA's empty Run tool window: the three ways to run something.
    const chooser = shortcutLabel("run.chooseConfig");
    return (
      <EmptyState>
        <div className={styles.emptyHints}>
          <T>To run your code, do one of the following:</T>
          <ul>
            <li>
              <T>Click the Run icon in the editor gutter</T>
            </li>
            <li>
              <T>{'Select "Run…" in the editor context menu'}</T>
            </li>
            <li>
              <T>Launch a</T>{" "}
              <button type="button" className={styles.noticeLink} onClick={() => void executeAction("run.editConfigs")}>
                <T>run configuration</T>
              </button>
              {chooser && <span className={styles.chooserMuted}> ({chooser})</span>}
            </li>
          </ul>
        </div>
      </EmptyState>
    );
  }

  const id = "session" in current ? current.session.id : current.trace.id;
  return (
    <div className={styles.root}>
      <div
        className={styles.panel}
        role="tabpanel"
        id={`openidea-run-panel-${id}`}
        aria-labelledby={`openidea-run-tab-${id}`}
      >
        {"session" in current ? (
          <SessionPanel key={id} session={current.session} />
        ) : current.trace.kind === "threads" ? (
          <ThreadDumpPanel key={id} tab={current.trace} />
        ) : current.trace.kind === "dotnetCounters" ? (
          <CountersPanel key={id} tab={current.trace} />
        ) : current.trace.kind === "gcHeap" ? (
          <GcHeapPanel key={id} tab={current.trace} />
        ) : current.trace.kind === "tests" ? (
          <ImportedTestsPanel key={id} tab={current.trace} />
        ) : (
          <StackTracePanel key={id} tab={current.trace} />
        )}
      </div>
    </div>
  );
}

function PluginLogTailPane({
  pluginId,
  path,
  title,
  running,
  softWrap,
  follow,
  onFollowChange,
  findOpen,
  onFindOpenChange,
  cwd,
  module,
  container,
}: {
  pluginId: string;
  path: string;
  title: string;
  running: boolean;
  softWrap: boolean;
  follow: boolean;
  onFollowChange: (v: boolean) => void;
  findOpen: boolean;
  onFindOpenChange: (v: boolean) => void;
  cwd: string;
  module?: string | null;
  container?: string | null;
}) {
  const shown = usePaneShown();
  const model = useMemo(() => new ConsoleModel(), []);
  const [version, setVersion] = useState(0);
  const [exists, setExists] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const offsetRef = useRef(0);

  useEffect(() => {
    if (!shown) return;
    let cancelled = false;
    // A read slower than the interval must not start another one from the same offset.
    let polling = false;
    const poll = async () => {
      if (!isTauri() || polling) return;
      polling = true;
      try {
        const chunk = await call(commands.pluginRunLogTail(pluginId, path, offsetRef.current, null));
        if (cancelled) return;
        setError(null);
        setExists(chunk.exists);
        offsetRef.current = Number(chunk.offset);
        if (chunk.truncated) {
          model.clear();
        }
        if (chunk.content) {
          model.append({ kind: "stdout", text: chunk.content });
        }
        if (chunk.truncated || chunk.content) {
          setVersion((v) => v + 1);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        polling = false;
      }
    };
    void poll();
    if (!running)
      return () => {
        cancelled = true;
      };
    const timer = setInterval(() => void poll(), 1200);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pluginId, path, running, model, shown]);

  return (
    <>
      {error && <div className={styles.notice}>{error}</div>}
      {!error && !exists && <div className={styles.notice}>{tx("Waiting for output…")}</div>}
      <ConsoleView
        model={model}
        version={version}
        softWrap={softWrap}
        follow={follow}
        onFollowChange={onFollowChange}
        findOpen={findOpen}
        onFindOpenChange={onFindOpenChange}
        cwd={cwd}
        module={module}
        container={container}
        onClear={() => {
          model.clear();
          setVersion((v) => v + 1);
        }}
        occurrences="run"
        aria-label={title}
      />
    </>
  );
}
