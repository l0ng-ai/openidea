/**
 * Level 1 — Per-task Session Usage & Trace Inspector docked inside `SessionEditor`.
 * Shows three-state asset accounting (`Observed` / `Inferred` / `LoadedOnly` / `Unused`)
 * across MCP & Tools, Skills, Memory & Rules, and Unified Plugins (Agent Bundles + IDE WASM),
 * plus a chronological Turn Trace Waterfall and 1-click disable/open/export actions.
 */
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AgentEntry,
  AgentMemoryOp,
  AgentPluginEcosystem,
  AgentSkillMode,
  AgentTask,
  AttributionConfidence,
  MemoryUsageRow,
  ObservabilityScope,
  SessionObservabilityReport,
  SkillTriggerKind,
  TraceSpan,
} from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { Icon, IconButton, Spinner, T, copyText, tooltipAttrs } from "@/ui";
import { editorService, notifications } from "@/workbench/contributions";
import { costLabel } from "./composerModel";
import {
  defaultObservabilityBackend,
  formatBytes,
  formatCompactTokens,
  formatLatencyMs,
  openWorkspaceObservability,
  taskInspectorUi,
  useObservabilityUi,
  type ObservabilityBackend,
  type ObservabilityFacet,
} from "./observabilityModel";
import { setTaskMcpOverrides, setTaskSkillOverrides } from "./store";
import styles from "./Observability.module.css";

export interface SessionUsageInspectorProps {
  task: AgentTask;
  entries: readonly AgentEntry[] | null;
  entriesRevision: number;
  onJumpToEntry?: (entryIndex: number) => void;
  onOpenSubagent?: (subagentId: string) => void;
  backend?: ObservabilityBackend;
}

function confidenceChipClass(confidence: AttributionConfidence, unused: boolean): string | undefined {
  if (unused) return styles.chipUnused;
  switch (confidence) {
    case "observed":
      return styles.chipObserved;
    case "inferred":
      return styles.chipInferred;
    case "loadedOnly":
      return styles.chipLoaded;
  }
}

function confidenceLabel(confidence: AttributionConfidence, unused: boolean, tx: ReturnType<typeof useTx>): string {
  if (unused) return tx("Unused");
  switch (confidence) {
    case "observed":
      return tx("Observed");
    case "inferred":
      return tx("Inferred");
    case "loadedOnly":
      return tx("LoadedOnly");
  }
}

function ecosystemLabel(eco: AgentPluginEcosystem, tx: ReturnType<typeof useTx>): string {
  switch (eco) {
    case "ideWasm":
      return tx("IDE WASM");
    case "agentBundle":
      return tx("Agent Bundle");
    case "ideCore":
      return tx("IDE Core");
  }
}

function triggerLabel(trigger: SkillTriggerKind, tx: ReturnType<typeof useTx>): string {
  switch (trigger) {
    case "skillTool":
      return tx("Skill tool");
    case "slashCommand":
      return tx("/Slash");
    case "skillFileRead":
      return tx("SKILL.md read");
  }
}

function memoryOpsLabel(ops: readonly AgentMemoryOp[], tx: ReturnType<typeof useTx>): string {
  const hasRead = ops.includes("read");
  const hasWrite = ops.includes("write");
  if (hasRead && hasWrite) return tx("Read + Write");
  if (hasWrite) return tx("Write");
  if (hasRead) return tx("Read");
  if (ops.includes("loaded")) return tx("Startup inject");
  return tx("Unmatched");
}

function scopeKey(scope: ObservabilityScope): string {
  if (scope.kind === "turn") return `turn:${scope.turn}`;
  if (scope.kind === "subagent") return `sub:${scope.id}`;
  return "session";
}

export function SessionUsageInspector({
  task,
  entries,
  entriesRevision,
  onJumpToEntry,
  onOpenSubagent,
  backend = defaultObservabilityBackend,
}: SessionUsageInspectorProps) {
  const tx = useTx();
  const ui = useObservabilityUi((s) => taskInspectorUi(s, task.id));
  const setScope = useObservabilityUi((s) => s.setScope);
  const setFacet = useObservabilityUi((s) => s.setFacet);
  const closeInspector = useObservabilityUi((s) => s.closeInspector);

  const [report, setReport] = useState<SessionObservabilityReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const activeScopeKey = scopeKey(ui.scope);
  const entryCount = entries?.length ?? 0;

  const refresh = useCallback(() => {
    let alive = true;
    setLoading((prev) => prev && !report);
    setError(null);
    void backend
      .sessionReport(task.id, ui.scope)
      .then((next) => {
        if (!alive) return;
        setReport(next);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by serialized scope, task updates, and entriesRevision
  }, [
    backend,
    task.id,
    activeScopeKey,
    entryCount,
    entriesRevision,
    task.updatedMs,
    task.mcpOverrides,
    task.skillOverrides,
  ]);

  useEffect(() => refresh(), [refresh]);

  const handleDisableMcp = async (serverName: string) => {
    try {
      await setTaskMcpOverrides(task.id, { ...task.mcpOverrides, [serverName]: false });
      notifications().notify({
        level: "info",
        title: tx("MCP server disabled for this session"),
        body: serverName,
      });
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't change the setting"),
        body: String(e),
      });
    }
  };

  const handleSkillMode = async (skillName: string, mode: AgentSkillMode) => {
    try {
      await setTaskSkillOverrides(task.id, { ...task.skillOverrides, [skillName]: mode });
      notifications().notify({
        level: "info",
        title: tx("Skill mode updated for this session"),
        body: `${skillName} → ${mode}`,
      });
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't change the setting"),
        body: String(e),
      });
    }
  };

  const handleOpenFile = (filePath: string) => {
    void editorService().openFile(filePath, { focus: true });
  };

  const handleExportOtel = async () => {
    setExporting(true);
    try {
      const res = await backend.exportOtel(task.id, false);
      await copyText(res.json);
      notifications().notify({
        level: "info",
        title: tx("Copied OTel trace JSON"),
        body: formatMessage(tx("{count} spans copied in OpenTelemetry gen_ai.* format"), { count: res.spanCount }),
      });
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't export OTel trace"),
        body: String(e),
      });
    } finally {
      setExporting(false);
    }
  };

  const mcpCount = report?.kpis.mcpCalls ?? 0;
  const usedSkills = report ? report.skills.filter((s) => s.state === "invoked").length : 0;
  const usedPlugins = report ? report.plugins.filter((p) => p.state === "invoked").length : 0;

  const waterfallTotalMs = useMemo(() => {
    if (!report || report.waterfall.length === 0) return 1;
    return Math.max(report.kpis.durationMs, ...report.waterfall.map((s) => s.offsetMs + s.durationMs), 1);
  }, [report]);

  const builtinServers = useMemo(() => report?.mcpServers.filter((s) => s.builtin) ?? [], [report]);
  const externalServers = useMemo(() => report?.mcpServers.filter((s) => !s.builtin) ?? [], [report]);
  const observedMemories = useMemo(() => report?.memories.filter((m) => m.state === "invoked") ?? [], [report]);
  const loadedMemories = useMemo(() => report?.memories.filter((m) => m.state === "loadedOnly") ?? [], [report]);
  const unusedMemories = useMemo(() => report?.memories.filter((m) => m.state === "unused") ?? [], [report]);

  return (
    <aside className={styles.inspector} aria-label={tx("Session Usage & Trace")} data-testid="session-usage-inspector">
      <div className={styles.head}>
        <span className={styles.headTitle}>
          <Icon name="toolwindow-profiler" size={14} />
          <T>Session Usage &amp; Trace</T>
        </span>
        <div className={styles.headActions}>
          <IconButton
            size="small"
            icon="export"
            title="Export OTel JSON"
            disabled={exporting}
            onClick={() => void handleExportOtel()}
          />
          <IconButton
            size="small"
            icon="db-chart"
            title="Open Agent Observability"
            onClick={openWorkspaceObservability}
          />
          <IconButton size="small" icon="refresh" title="Refresh" onClick={refresh} />
          <IconButton size="small" icon="close" title="Close Usage Inspector" onClick={() => closeInspector(task.id)} />
        </div>
      </div>

      {/* Scope Selector */}
      <div className={styles.scopeBar}>
        <div className={styles.segmented} role="tablist" aria-label={tx("Observability scope")}>
          <button
            type="button"
            role="tab"
            aria-selected={ui.scope.kind === "session"}
            className={clsx(styles.segBtn, ui.scope.kind === "session" && styles.segBtnActive)}
            onClick={() => setScope(task.id, { kind: "session" })}
          >
            <T>Whole Session</T>
          </button>
          {(report?.turns ?? []).map((t) => {
            const active = ui.scope.kind === "turn" && ui.scope.turn === t.turnIndex;
            return (
              <button
                key={t.turnIndex}
                type="button"
                role="tab"
                aria-selected={active}
                className={clsx(styles.segBtn, active && styles.segBtnActive)}
                {...tooltipAttrs(t.promptPreview || undefined, undefined, true)}
                onClick={() => setScope(task.id, { kind: "turn", turn: t.turnIndex })}
              >
                {formatMessage(tx("Turn {turnNumber}"), { turnNumber: t.turnIndex })}
              </button>
            );
          })}
          {(report?.subagents ?? []).map((sub) => {
            const active = ui.scope.kind === "subagent" && ui.scope.id === sub.id;
            return (
              <button
                key={sub.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={clsx(styles.segBtn, active && styles.segBtnActive)}
                onClick={() => setScope(task.id, { kind: "subagent", id: sub.id })}
              >
                {formatMessage(tx("Subagent: {name}"), { name: sub.title })}
              </button>
            );
          })}
        </div>
      </div>

      {loading && !report ? (
        <div className={styles.emptyPane}>
          <Spinner size={14} /> <T>Loading usage telemetry…</T>
        </div>
      ) : error ? (
        <div className={styles.emptyPane} role="alert">
          {error}
        </div>
      ) : report ? (
        <>
          {/* KPI Strip */}
          <div className={styles.kpiGrid} data-testid="usage-kpi-strip">
            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>Duration</T>
              </span>
              <span className={styles.kpiVal}>{formatLatencyMs(report.kpis.durationMs)}</span>
              <span className={styles.kpiSub}>
                {formatMessage(tx("Model {model} · Tool {tool} · Wait {wait}"), {
                  model: formatLatencyMs(report.kpis.modelMs),
                  tool: formatLatencyMs(report.kpis.toolMs),
                  wait: formatLatencyMs(report.kpis.permissionWaitMs),
                })}
              </span>
            </div>
            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>Context &amp; Cost</T>
              </span>
              <span className={styles.kpiVal}>
                {report.kpis.contextUsedTokens != null && report.kpis.contextMaxTokens != null
                  ? `${formatCompactTokens(report.kpis.contextUsedTokens)} / ${formatCompactTokens(report.kpis.contextMaxTokens)}`
                  : tx("Unavailable")}
              </span>
              <span className={styles.kpiSub}>
                {report.kpis.cost ? costLabel(report.kpis.cost) : (report.model ?? report.provider)}
              </span>
            </div>
            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>Invocations</T>
              </span>
              <span className={styles.kpiVal}>
                {formatMessage(tx("{count} calls"), { count: report.kpis.totalCalls })}
                {report.kpis.failures > 0 && (
                  <>
                    {" · "}
                    <span className={styles.dangerText}>
                      {formatMessage(tx("{count} fail"), { count: report.kpis.failures })}
                    </span>
                  </>
                )}
              </span>
              <span className={styles.kpiSub}>
                {formatMessage(tx("{mcp} MCP · {skills} skill · {mem} mem"), {
                  mcp: report.kpis.mcpCalls,
                  skills: report.kpis.skillUses,
                  mem: report.kpis.memoryReads + report.kpis.memoryWrites,
                })}
              </span>
            </div>
            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>Asset Efficiency</T>
              </span>
              <span className={styles.kpiVal}>
                {report.kpis.usedAssets} / {report.kpis.attachedAssets} <T>active</T>
              </span>
              <span className={styles.kpiSub}>
                {report.kpis.unusedMcpSchemaTokens > 0
                  ? formatMessage(tx("~{tokens} unused MCP schema tok"), {
                      tokens: formatCompactTokens(report.kpis.unusedMcpSchemaTokens),
                    })
                  : tx("No unused MCP overhead")}
              </span>
            </div>
          </div>

          {/* 4-Facet Tabs */}
          <div className={styles.tabsBar} role="tablist" aria-label={tx("Observability facets")}>
            {(
              [
                { id: "mcp", label: tx("MCP & Tools"), badge: String(mcpCount + report.kpis.builtinCalls) },
                { id: "skills", label: tx("Skills"), badge: `${usedSkills}/${report.skills.length}` },
                { id: "memory", label: tx("Memory"), badge: String(report.memories.length) },
                { id: "plugins", label: tx("Plugins"), badge: `${usedPlugins}/${report.plugins.length}` },
              ] satisfies ReadonlyArray<{ id: ObservabilityFacet; label: string; badge: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={ui.facet === tab.id}
                className={clsx(styles.tabBtn, ui.facet === tab.id && styles.tabBtnActive)}
                onClick={() => setFacet(task.id, tab.id)}
              >
                <span>{tab.label}</span>
                <span className={styles.tabCount}>{tab.badge}</span>
              </button>
            ))}
          </div>

          {/* Facet Body */}
          <div className={styles.body}>
            {ui.facet === "mcp" && (
              <table className={styles.table} data-testid="usage-mcp-table">
                <thead>
                  <tr>
                    <th>
                      <T>Server / Tool</T>
                    </th>
                    <th>
                      <T>State</T>
                    </th>
                    <th className={styles.numCell}>
                      <T>Calls</T>
                    </th>
                    <th className={styles.numCell}>
                      <T>Latency</T>
                    </th>
                    <th>
                      <T>Origin</T>
                    </th>
                    <th>
                      <T>Action</T>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {builtinServers.length > 0 && (
                    <>
                      <tr className={styles.groupRow}>
                        <td colSpan={6}>
                          {report.serverVerifiedIdeMcpCalls > 0
                            ? formatMessage(tx("OpenIDEA Built-in MCP ({count} server-verified)"), {
                                count: report.serverVerifiedIdeMcpCalls,
                              })
                            : tx("OpenIDEA Built-in MCP")}
                        </td>
                      </tr>
                      {builtinServers.flatMap((srv) =>
                        srv.tools.length > 0 ? (
                          srv.tools.map((tool) => (
                            <tr key={`ide:${tool.name}`}>
                              <td className={styles.monoCell} title={tool.name}>
                                {tool.displayName}
                              </td>
                              <td>
                                <span className={clsx(styles.chip, confidenceChipClass(tool.confidence, false))}>
                                  {confidenceLabel(tool.confidence, false, tx)}
                                </span>
                              </td>
                              <td className={styles.numCell}>
                                {tool.calls}
                                {tool.failures > 0 && <span className={styles.dangerText}> ({tool.failures})</span>}
                              </td>
                              <td className={styles.numCell} title={formatBytes(tool.outputBytes)}>
                                {formatLatencyMs(tool.totalMs)}
                              </td>
                              <td>
                                {tool.plugin ? (
                                  <span
                                    className={clsx(
                                      styles.chip,
                                      tool.plugin.ecosystem === "ideWasm" && styles.chipAccent,
                                    )}
                                  >
                                    {tool.plugin.name}
                                  </span>
                                ) : (
                                  tx("IDE Core")
                                )}
                              </td>
                              <td>
                                {tool.firstEntryIndex != null && onJumpToEntry && (
                                  <button
                                    type="button"
                                    className={styles.inlineAction}
                                    onClick={() => onJumpToEntry(tool.firstEntryIndex!)}
                                  >
                                    <T>Jump</T>
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))
                        ) : (
                          <tr key="ide:unused" className={styles.unusedRow}>
                            <td className={styles.monoCell}>
                              openidea (~{formatCompactTokens(srv.estSchemaTokens)} tok)
                            </td>
                            <td>
                              <span className={clsx(styles.chip, styles.chipUnused)}>
                                <T>Unused</T>
                              </span>
                            </td>
                            <td className={styles.numCell}>0</td>
                            <td className={styles.numCell}>—</td>
                            <td>
                              <T>IDE Core</T>
                            </td>
                            <td>
                              {task.status !== "archived" && (
                                <button
                                  type="button"
                                  className={styles.inlineAction}
                                  onClick={() => void handleDisableMcp("openidea")}
                                >
                                  <T>Disable</T>
                                </button>
                              )}
                            </td>
                          </tr>
                        ),
                      )}
                    </>
                  )}

                  {externalServers.length > 0 && (
                    <>
                      <tr className={styles.groupRow}>
                        <td colSpan={6}>
                          {formatMessage(tx("External MCP Servers ({used} invoked · {unused} unused)"), {
                            used: externalServers.filter((s) => s.state === "invoked").length,
                            unused: externalServers.filter((s) => s.state === "unused").length,
                          })}
                        </td>
                      </tr>
                      {externalServers.flatMap((srv) =>
                        srv.tools.length > 0 ? (
                          srv.tools.map((tool) => (
                            <tr key={`ext:${srv.name}:${tool.name}`}>
                              <td className={styles.monoCell} title={`${srv.name}: ${tool.name}`}>
                                {srv.name}: {tool.displayName}
                              </td>
                              <td>
                                <span className={clsx(styles.chip, confidenceChipClass(tool.confidence, false))}>
                                  {confidenceLabel(tool.confidence, false, tx)}
                                </span>
                              </td>
                              <td className={styles.numCell}>
                                {tool.calls}
                                {tool.failures > 0 && <span className={styles.dangerText}> ({tool.failures})</span>}
                              </td>
                              <td className={styles.numCell} title={formatBytes(tool.outputBytes)}>
                                {formatLatencyMs(tool.totalMs)}
                              </td>
                              <td>
                                {srv.plugin ? (
                                  <span className={styles.chip}>{srv.plugin.name}</span>
                                ) : srv.scope === "workspace" ? (
                                  tx("Workspace")
                                ) : (
                                  tx("User MCP")
                                )}
                              </td>
                              <td>
                                {tool.firstEntryIndex != null && onJumpToEntry && (
                                  <button
                                    type="button"
                                    className={styles.inlineAction}
                                    onClick={() => onJumpToEntry(tool.firstEntryIndex!)}
                                  >
                                    {tool.failures > 0 ? <T>Error</T> : <T>Jump</T>}
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))
                        ) : (
                          <tr key={`ext-unused:${srv.name}`} className={styles.unusedRow}>
                            <td
                              className={styles.monoCell}
                              title={`${srv.name} (~${formatCompactTokens(srv.estSchemaTokens)} tok)`}
                            >
                              {srv.name} (~{formatCompactTokens(srv.estSchemaTokens)})
                            </td>
                            <td>
                              <span className={clsx(styles.chip, styles.chipUnused)}>
                                <T>Unused</T>
                              </span>
                            </td>
                            <td className={styles.numCell}>0</td>
                            <td className={styles.numCell}>—</td>
                            <td>
                              {srv.plugin
                                ? srv.plugin.name
                                : srv.scope === "workspace"
                                  ? tx("Workspace")
                                  : tx("User MCP")}
                            </td>
                            <td>
                              {task.status !== "archived" && (
                                <button
                                  type="button"
                                  className={styles.inlineAction}
                                  onClick={() => void handleDisableMcp(srv.name)}
                                >
                                  <T>Disable</T>
                                </button>
                              )}
                            </td>
                          </tr>
                        ),
                      )}
                    </>
                  )}

                  {report.builtinTools.length > 0 && (
                    <>
                      <tr className={styles.groupRow}>
                        <td colSpan={6}>
                          <T>Built-in Harness Tools</T>
                        </td>
                      </tr>
                      {report.builtinTools.map((tool) => (
                        <tr key={`builtin:${tool.name}`}>
                          <td className={styles.monoCell} title={tool.name}>
                            {tool.displayName}
                          </td>
                          <td>
                            <span className={clsx(styles.chip, confidenceChipClass(tool.confidence, false))}>
                              {confidenceLabel(tool.confidence, false, tx)}
                            </span>
                          </td>
                          <td className={styles.numCell}>
                            {tool.calls}
                            {tool.failures > 0 && <span className={styles.dangerText}> ({tool.failures})</span>}
                          </td>
                          <td className={styles.numCell} title={formatBytes(tool.outputBytes)}>
                            {formatLatencyMs(tool.totalMs)}
                          </td>
                          <td>{report.provider}</td>
                          <td>
                            {tool.firstEntryIndex != null && onJumpToEntry && (
                              <button
                                type="button"
                                className={styles.inlineAction}
                                onClick={() => onJumpToEntry(tool.firstEntryIndex!)}
                              >
                                <T>Jump</T>
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </>
                  )}

                  {builtinServers.length === 0 && externalServers.length === 0 && report.builtinTools.length === 0 && (
                    <tr>
                      <td colSpan={6} className={styles.emptyPane}>
                        <T>No MCP servers or tools recorded in this scope yet.</T>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}

            {ui.facet === "skills" && (
              <table className={styles.table} data-testid="usage-skills-table">
                <thead>
                  <tr>
                    <th>
                      <T>Skill</T>
                    </th>
                    <th>
                      <T>Trigger</T>
                    </th>
                    <th>
                      <T>State</T>
                    </th>
                    <th className={styles.numCell}>
                      <T>Uses</T>
                    </th>
                    <th>
                      <T>Turns</T>
                    </th>
                    <th>
                      <T>Origin</T>
                    </th>
                    <th>
                      <T>Action</T>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {report.skills.length === 0 ? (
                    <tr>
                      <td colSpan={7} className={styles.emptyPane}>
                        <T>No skills attached or invoked in this session.</T>
                      </td>
                    </tr>
                  ) : (
                    report.skills.map((sk) => {
                      const unused = sk.state === "unused";
                      return (
                        <tr key={sk.name} className={clsx(unused && styles.unusedRow)}>
                          <td className={styles.monoCell}>{sk.name}</td>
                          <td>
                            {sk.triggers.length > 0 ? (
                              sk.triggers.map((tr) => (
                                <span key={tr} className={clsx(styles.chip, styles.chipAccent)}>
                                  {triggerLabel(tr, tx)}
                                </span>
                              ))
                            ) : (
                              <span>{sk.mode === "slashOnly" ? tx("/Slash only") : tx("Auto (staged)")}</span>
                            )}
                          </td>
                          <td>
                            <span className={clsx(styles.chip, confidenceChipClass(sk.confidence, unused))}>
                              {confidenceLabel(sk.confidence, unused, tx)}
                            </span>
                          </td>
                          <td className={styles.numCell}>{sk.invocations}</td>
                          <td className={styles.monoCell}>
                            {sk.turnsUsed.length > 0 ? sk.turnsUsed.map((t) => `T${t}`).join(", ") : "—"}
                          </td>
                          <td>{sk.plugin ? sk.plugin.name : sk.source}</td>
                          <td>
                            <div className={styles.headActions}>
                              {sk.path && (
                                <button
                                  type="button"
                                  className={styles.inlineAction}
                                  onClick={() => handleOpenFile(`${sk.path}/SKILL.md`)}
                                >
                                  <T>Open</T>
                                </button>
                              )}
                              {unused && task.status !== "archived" && (
                                <button
                                  type="button"
                                  className={styles.inlineAction}
                                  onClick={() =>
                                    void handleSkillMode(sk.name, sk.mode === "auto" ? "slashOnly" : "off")
                                  }
                                >
                                  {sk.mode === "auto" ? <T>/Slash</T> : <T>Off</T>}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            )}

            {ui.facet === "memory" && (
              <>
                <div className={styles.provenanceBanner}>
                  <span>
                    <T>
                      Observed reads and writes are separated from startup instruction files (LoadedOnly), whose
                      influence on a generation cannot be proven.
                    </T>
                  </span>
                </div>
                <table className={styles.table} data-testid="usage-memory-table">
                  <thead>
                    <tr>
                      <th>
                        <T>Memory / Instruction</T>
                      </th>
                      <th>
                        <T>Operation</T>
                      </th>
                      <th>
                        <T>Confidence</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Ops</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Tokens</T>
                      </th>
                      <th>
                        <T>Action</T>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {observedMemories.length > 0 && (
                      <>
                        <tr className={styles.groupRow}>
                          <td colSpan={6}>
                            <T>Observed File Operations (Explicit Read / Write)</T>
                          </td>
                        </tr>
                        {observedMemories.map((m) => (
                          <MemoryRowView key={m.id} row={m} tx={tx} onOpen={handleOpenFile} />
                        ))}
                      </>
                    )}
                    {loadedMemories.length > 0 && (
                      <>
                        <tr className={styles.groupRow}>
                          <td colSpan={6}>
                            <T>Preloaded Context Instructions (LoadedOnly — Influence Unverified)</T>
                          </td>
                        </tr>
                        {loadedMemories.map((m) => (
                          <MemoryRowView key={m.id} row={m} tx={tx} onOpen={handleOpenFile} />
                        ))}
                      </>
                    )}
                    {unusedMemories.length > 0 && (
                      <>
                        <tr className={styles.groupRow}>
                          <td colSpan={6}>
                            <T>Unmatched Path-Scoped Rules &amp; Notes</T>
                          </td>
                        </tr>
                        {unusedMemories.map((m) => (
                          <MemoryRowView key={m.id} row={m} tx={tx} onOpen={handleOpenFile} />
                        ))}
                      </>
                    )}
                    {report.memories.length === 0 && (
                      <tr>
                        <td colSpan={6} className={styles.emptyPane}>
                          <T>No instruction or memory files discovered for this workspace.</T>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </>
            )}

            {ui.facet === "plugins" && (
              <table className={styles.table} data-testid="usage-plugins-table">
                <thead>
                  <tr>
                    <th>
                      <T>Plugin</T>
                    </th>
                    <th>
                      <T>Ecosystem</T>
                    </th>
                    <th>
                      <T>State</T>
                    </th>
                    <th className={styles.numCell}>
                      <T>MCP</T>
                    </th>
                    <th className={styles.numCell}>
                      <T>Skills</T>
                    </th>
                    <th className={styles.numCell}>
                      <T>Memory</T>
                    </th>
                    <th className={styles.numCell}>
                      <T>Latency</T>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {report.plugins.length === 0 ? (
                    <tr>
                      <td colSpan={7} className={styles.emptyPane}>
                        <T>No Agent Bundles or IDE WASM plugins active in this session.</T>
                      </td>
                    </tr>
                  ) : (
                    report.plugins.map((pl) => {
                      const unused = pl.state === "unused";
                      return (
                        <tr key={`${pl.ecosystem}:${pl.id}`} className={clsx(unused && styles.unusedRow)}>
                          <td>
                            <strong>{pl.name}</strong>
                          </td>
                          <td>
                            <span className={clsx(styles.chip, pl.ecosystem === "ideWasm" && styles.chipAccent)}>
                              {ecosystemLabel(pl.ecosystem, tx)}
                            </span>
                          </td>
                          <td>
                            <span className={clsx(styles.chip, confidenceChipClass(pl.confidence, unused))}>
                              {confidenceLabel(pl.confidence, unused, tx)}
                            </span>
                          </td>
                          <td className={styles.numCell}>
                            {pl.mcpCalls}
                            {pl.failures > 0 && <span className={styles.dangerText}> ({pl.failures})</span>}
                          </td>
                          <td className={styles.numCell}>{pl.skillUses}</td>
                          <td className={styles.numCell}>{pl.memoryOps}</td>
                          <td className={styles.numCell}>{pl.totalMs > 0 ? formatLatencyMs(pl.totalMs) : "—"}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>

          {/* Chronological Trace Waterfall */}
          <div className={styles.waterfall} data-testid="usage-waterfall">
            <div className={styles.wfHead}>
              <span className={styles.wfTitle}>
                <T>Trace Waterfall</T> · {formatLatencyMs(waterfallTotalMs)}
              </span>
              <div className={styles.wfLegend}>
                <span className={styles.wfLegendItem}>
                  <i className={clsx(styles.wfSwatch, styles.swatchModel)} aria-hidden />
                  <T>Model</T>
                </span>
                <span className={styles.wfLegendItem}>
                  <i className={clsx(styles.wfSwatch, styles.swatchTool)} aria-hidden />
                  <T>Tool/MCP</T>
                </span>
                <span className={styles.wfLegendItem}>
                  <i className={clsx(styles.wfSwatch, styles.swatchWait)} aria-hidden />
                  <T>Approval</T>
                </span>
                <span className={styles.wfLegendItem}>
                  <i className={clsx(styles.wfSwatch, styles.swatchErr)} aria-hidden />
                  <T>Error</T>
                </span>
                <span className={styles.wfLegendItem}>
                  <i className={clsx(styles.wfSwatch, styles.swatchSub)} aria-hidden />
                  <T>Subagent</T>
                </span>
              </div>
            </div>
            {report.waterfall.length === 0 ? (
              <div className={styles.emptyPane}>
                <T>No execution spans captured in this scope.</T>
              </div>
            ) : (
              <div className={styles.wfRows}>
                {report.waterfall.map((span) => (
                  <WaterfallRow
                    key={span.id}
                    span={span}
                    totalMs={waterfallTotalMs}
                    onClick={() => {
                      if (span.subagentId && onOpenSubagent) onOpenSubagent(span.subagentId);
                      else if (span.entryIndex != null && onJumpToEntry) onJumpToEntry(span.entryIndex);
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        </>
      ) : null}
    </aside>
  );
}

function MemoryRowView({
  row,
  tx,
  onOpen,
}: {
  row: MemoryUsageRow;
  tx: ReturnType<typeof useTx>;
  onOpen: (path: string) => void;
}) {
  const unused = row.state === "unused";
  const opsCount = row.readCount + row.writeCount;
  return (
    <tr className={clsx(unused && styles.unusedRow)}>
      <td className={styles.monoCell} title={row.path}>
        {row.title}
      </td>
      <td>
        <span className={clsx(styles.chip, opsCount > 0 && styles.chipObserved)}>{memoryOpsLabel(row.ops, tx)}</span>
      </td>
      <td>
        <span className={clsx(styles.chip, confidenceChipClass(row.confidence, unused))}>
          {confidenceLabel(row.confidence, unused, tx)}
        </span>
      </td>
      <td className={styles.numCell}>{opsCount > 0 ? opsCount : "—"}</td>
      <td className={styles.numCell}>~{formatCompactTokens(row.approxTokens)}</td>
      <td>
        <button type="button" className={styles.inlineAction} onClick={() => onOpen(row.path)}>
          <T>Open</T>
        </button>
      </td>
    </tr>
  );
}

function WaterfallRow({ span, totalMs, onClick }: { span: TraceSpan; totalMs: number; onClick: () => void }) {
  const leftPct = Math.min(98, (span.offsetMs / totalMs) * 100);
  const totalWidthPct = Math.max(1.5, Math.min(100 - leftPct, (span.durationMs / totalMs) * 100));
  const waitRatio = span.durationMs > 0 ? Math.min(1, span.waitMs / span.durationMs) : 0;
  const waitWidthPct = totalWidthPct * waitRatio;
  const execWidthPct = Math.max(0.8, totalWidthPct - waitWidthPct);
  const barClass =
    span.status === "failed"
      ? styles.swatchErr
      : span.kind === "model"
        ? styles.swatchModel
        : span.kind === "subagent"
          ? styles.swatchSub
          : styles.swatchTool;

  return (
    <button
      type="button"
      className={styles.wfRow}
      title={span.error ? `${span.label} — ${span.error}` : span.label}
      onClick={onClick}
    >
      <span className={clsx(styles.wfName, span.depth > 0 && styles.wfNameIndent)}>
        {span.depth > 0 ? `↳ ${span.label}` : span.label}
      </span>
      <span className={styles.wfTrack} aria-hidden>
        {waitWidthPct > 0.2 && (
          <span
            className={clsx(styles.wfBar, styles.swatchWait)}
            style={{ left: `${leftPct}%`, width: `${waitWidthPct}%` }}
          />
        )}
        <span
          className={clsx(styles.wfBar, barClass)}
          style={{ left: `${leftPct + waitWidthPct}%`, width: `${execWidthPct}%` }}
        />
      </span>
      <span className={clsx(styles.wfDur, span.status === "failed" && styles.dangerText)}>
        {formatLatencyMs(span.durationMs)}
      </span>
    </button>
  );
}
