/**
 * Session Usage & Trace editor.
 * Shows three-state asset accounting (`Observed` / `Inferred` / `LoadedOnly` / `Unused`)
 * across MCP & Tools, Skills, Memory & Rules, and Unified Plugins (Agent Bundles + IDE WASM),
 * plus a chronological Turn Trace Waterfall and 1-click disable/open/export actions.
 */
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentEntry,
  AgentMemoryOp,
  AgentPluginEcosystem,
  AgentSkillMode,
  AgentTask,
  AttributionConfidence,
  FileChangeProvenance,
  MemoryUsageRow,
  ObservabilityScope,
  SessionObservabilityReport,
  SkillTriggerKind,
  TraceSpan,
} from "@/bindings";
import { useAgentSettings } from "@/platform/agentSettings";
import { choosePath } from "@/platform/choosePath";
import { formatMessage, useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Button, EmptyState, IconButton, Select, type SelectOption, Spinner, T, Tabs, copyText } from "@/ui";
import { editorService, notifications, type EditorInput } from "@/workbench/contributions";
import { costLabel, tokenCount, turnTokensLabel } from "./composerModel";
import { providerName } from "./session/shared";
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
import { openTask, useAgents, setTaskMcpOverrides, setTaskSkillOverrides } from "./store";
import styles from "./Observability.module.css";

export interface SessionUsageInspectorProps {
  task: AgentTask;
  entries: readonly AgentEntry[] | null;
  entriesRevision: number;
  onJumpToEntry?: (entryIndex: number) => void;
  onOpenSubagent?: (subagentId: string) => void;
  backend?: ObservabilityBackend;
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

export function SessionUsageEditor({ input }: { input: EditorInput }) {
  const id = (input.data as { task: string }).task;
  const task = useAgents((s) => s.tasks.get(id));
  const entries = useAgents((s) => s.entries.get(id));
  const revision = useAgents((s) => s.entryRevisions.get(id) ?? 0);
  if (!task) return <EmptyState title="This agent task no longer exists" />;
  const jump = (target: number | string) => {
    useObservabilityUi.setState({ jump: { task: id, target } });
    openTask(id);
  };
  return (
    <SessionUsageInspector
      key={id}
      task={task}
      entries={entries ?? null}
      entriesRevision={revision}
      onJumpToEntry={jump}
      onOpenSubagent={jump}
    />
  );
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
  const [refreshId, setRefreshId] = useState(0);

  const [report, setReport] = useState<SessionObservabilityReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [saving, setSaving] = useState(false);
  const projectRoot = useProject((s) => s.project?.root ?? null);
  const provenanceFolders = useAgentSettings().observability.provenance;

  const activeScopeKey = scopeKey(ui.scope);
  const entryCount = entries?.length ?? 0;

  useEffect(() => {
    let alive = true;
    void backend
      .sessionReport(task.id, ui.scope)
      .then((next) => {
        if (!alive) return;
        setError(null);
        setReport(next);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
    };
  }, [
    backend,
    task.id,
    ui.scope,
    entryCount,
    entriesRevision,
    task.updatedMs,
    task.mcpOverrides,
    task.skillOverrides,
    refreshId,
  ]);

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

  const handleSaveProvenance = async () => {
    const configured = projectRoot ? provenanceFolders?.[projectRoot]?.folder?.trim() : "";
    const defaultPath =
      configured && projectRoot && !/^([/\\]|[A-Za-z]:)/.test(configured) ? `${projectRoot}/${configured}` : configured;
    const folder = await choosePath({
      directory: true,
      title: "Save AI Provenance To",
      defaultPath: defaultPath || projectRoot || undefined,
    });
    if (!folder) return;
    setSaving(true);
    try {
      const [markdown] = await backend.saveProvenance(task.id, folder);
      notifications().notify({
        level: "info",
        title: tx("Saved AI provenance"),
        body: markdown,
        actions: markdown
          ? [{ label: tx("Open"), run: () => void editorService().openFile(markdown, { focus: true }) }]
          : undefined,
      });
    } catch (e) {
      notifications().notify({ level: "error", title: tx("Couldn't save AI provenance"), body: String(e) });
    } finally {
      setSaving(false);
    }
  };

  const mcpCount = report?.kpis.mcpCalls ?? 0;
  const usedSkills = report ? report.skills.filter((s) => s.state === "invoked").length : 0;
  const usedPlugins = report ? report.plugins.filter((p) => p.state === "invoked").length : 0;

  const waterfallTotalMs = useMemo(() => {
    if (!report) return 1;
    return report.waterfall.reduce(
      (end, span) => Math.max(end, span.offsetMs + span.durationMs),
      Math.max(report.kpis.durationMs, 1),
    );
  }, [report]);

  const builtinServers = useMemo(() => report?.mcpServers.filter((s) => s.builtin) ?? [], [report]);
  const externalServers = useMemo(() => report?.mcpServers.filter((s) => !s.builtin) ?? [], [report]);
  const observedMemories = useMemo(() => report?.memories.filter((m) => m.state === "invoked") ?? [], [report]);
  const loadedMemories = useMemo(() => report?.memories.filter((m) => m.state === "loadedOnly") ?? [], [report]);
  const unusedMemories = useMemo(() => report?.memories.filter((m) => m.state === "unused") ?? [], [report]);

  const scopes: (SelectOption & { scope: ObservabilityScope })[] = [
    { value: "session", label: tx("Whole Session"), scope: { kind: "session" } },
    ...(report?.turns ?? []).map((t) => ({
      value: `turn:${t.turnIndex}`,
      label: formatMessage(tx("Turn {turnNumber}"), { turnNumber: t.turnIndex }),
      detail: t.promptPreview,
      verbatimDetail: true,
      keywords: t.promptPreview,
      scope: { kind: "turn" as const, turn: t.turnIndex },
    })),
    ...(report?.subagents ?? []).map((sub) => ({
      value: `sub:${sub.id}`,
      label: formatMessage(tx("Subagent: {name}"), { name: sub.title }),
      scope: { kind: "subagent" as const, id: sub.id },
    })),
  ];
  const prompt = scopes.find((option) => option.value === activeScopeKey)?.detail;
  return (
    <section
      className={clsx(styles.usageEditor, styles.inspector)}
      aria-label={tx("Session Usage & Trace")}
      data-testid="session-usage-inspector"
    >
      <div className={styles.head}>
        <Select
          variant="ghost"
          className={styles.scopeSelect}
          aria-label="Observability scope"
          searchable
          value={activeScopeKey}
          options={scopes}
          onChange={(value) => {
            const option = scopes.find((s) => s.value === value);
            if (option) setScope(task.id, option.scope);
          }}
        />
        <span className={styles.headTitle} title={prompt || task.title}>
          {prompt || task.title}
        </span>
        <div className={styles.headActions}>
          <IconButton
            size="small"
            icon="download"
            title="Save AI Provenance…"
            disabled={saving}
            onClick={() => void handleSaveProvenance()}
          />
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
          <IconButton size="small" icon="refresh" title="Refresh" onClick={() => setRefreshId((n) => n + 1)} />
        </div>
      </div>
      {!error && (!report || scopeKey(report.scope) !== activeScopeKey) ? (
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
                <T>Total Tokens</T>
              </span>
              <span className={styles.kpiVal}>
                {report.kpis.tokens
                  ? tokenCount(report.kpis.tokens.input + report.kpis.tokens.output)
                  : tx("Unavailable")}
              </span>
              <span className={styles.kpiSub}>
                {report.kpis.tokens
                  ? turnTokensLabel(report.kpis.tokens)
                  : report.scope.kind === "subagent"
                    ? tx("Included in its turn")
                    : tx("No token counts reported")}
              </span>
              {!!report.kpis.tokens?.missingTurns && (
                <span className={styles.kpiSub}>
                  {formatMessage(tx("Turns without counts: {count}"), {
                    count: report.kpis.tokens.missingTurns,
                  })}
                </span>
              )}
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
                      {formatMessage(tx("{name} failed"), { name: report.kpis.failures })}
                    </span>
                  </>
                )}
              </span>
              <span className={styles.kpiSub}>
                {formatMessage(tx("MCP {mcp} · Skills {skills} · Memory {mem}"), {
                  mcp: report.kpis.mcpCalls,
                  skills: report.kpis.skillUses,
                  mem: report.kpis.memoryReads + report.kpis.memoryWrites,
                })}
              </span>
            </div>
            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>Resource Usage</T>
              </span>
              <span className={styles.kpiVal}>
                {report.kpis.usedAssets} / {report.kpis.attachedAssets} <T>active</T>
              </span>
              <span className={styles.kpiSub}>
                {report.kpis.unusedMcpSchemaTokens > 0
                  ? formatMessage(tx("~{tokens} unused MCP schema tokens"), {
                      tokens: formatCompactTokens(report.kpis.unusedMcpSchemaTokens),
                    })
                  : tx("No unused MCP overhead")}
              </span>
            </div>
          </div>

          <Tabs
            variant="compact"
            className={styles.tabsBar}
            aria-label="Observability facets"
            activeId={ui.facet}
            onSelect={(id) => setFacet(task.id, id as ObservabilityFacet)}
            items={[
              { id: "trace", label: tx("Trace") },
              { id: "mcp", label: tx("MCP & Tools"), badge: String(mcpCount + report.kpis.builtinCalls) },
              { id: "skills", label: tx("Skills"), badge: `${usedSkills}/${report.skills.length}` },
              { id: "memory", label: tx("Memory"), badge: String(report.memories.length) },
              { id: "plugins", label: tx("Plugins"), badge: `${usedPlugins}/${report.plugins.length}` },
              { id: "changes", label: tx("Changes"), badge: String(report.changes.length) },
            ].map(({ id, label, badge }) => ({
              id,
              label,
              trailing: badge && <span className={styles.tabCount}>{badge}</span>,
            }))}
          />
          {/* Facet Body */}
          <div key={activeScopeKey + ui.facet} className={styles.body}>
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
                              <td>{confidenceLabel(tool.confidence, false, tx)}</td>
                              <td className={styles.numCell}>
                                {tool.calls}
                                {tool.failures > 0 && <span className={styles.dangerText}> ({tool.failures})</span>}
                              </td>
                              <td className={styles.numCell} title={formatBytes(tool.outputBytes)}>
                                {formatLatencyMs(tool.totalMs)}
                              </td>
                              <td>{tool.plugin?.name ?? tx("IDE Core")}</td>
                              <td>
                                {tool.firstEntryIndex != null && onJumpToEntry && (
                                  <Button
                                    variant="ghost"
                                    size="small"
                                    onClick={() => onJumpToEntry(tool.firstEntryIndex!)}
                                  >
                                    <T>Jump</T>
                                  </Button>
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
                              <T>Unused</T>
                            </td>
                            <td className={styles.numCell}>0</td>
                            <td className={styles.numCell}>—</td>
                            <td>
                              <T>IDE Core</T>
                            </td>
                            <td>
                              {task.status !== "archived" && (
                                <Button variant="ghost" size="small" onClick={() => void handleDisableMcp("openidea")}>
                                  <T>Disable</T>
                                </Button>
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
                              <td>{confidenceLabel(tool.confidence, false, tx)}</td>
                              <td className={styles.numCell}>
                                {tool.calls}
                                {tool.failures > 0 && <span className={styles.dangerText}> ({tool.failures})</span>}
                              </td>
                              <td className={styles.numCell} title={formatBytes(tool.outputBytes)}>
                                {formatLatencyMs(tool.totalMs)}
                              </td>
                              <td>
                                {srv.plugin?.name ?? (srv.scope === "workspace" ? tx("Workspace") : tx("User MCP"))}
                              </td>
                              <td>
                                {tool.firstEntryIndex != null && onJumpToEntry && (
                                  <Button
                                    variant="ghost"
                                    size="small"
                                    onClick={() => onJumpToEntry(tool.firstEntryIndex!)}
                                  >
                                    {tool.failures > 0 ? <T>Error</T> : <T>Jump</T>}
                                  </Button>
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
                              <T>Unused</T>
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
                                <Button variant="ghost" size="small" onClick={() => void handleDisableMcp(srv.name)}>
                                  <T>Disable</T>
                                </Button>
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
                          <td>{confidenceLabel(tool.confidence, false, tx)}</td>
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
                              <Button variant="ghost" size="small" onClick={() => onJumpToEntry(tool.firstEntryIndex!)}>
                                <T>Jump</T>
                              </Button>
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
                        <tr key={sk.name} className={unused ? styles.unusedRow : undefined}>
                          <td className={styles.monoCell}>{sk.name}</td>
                          <td>
                            {sk.triggers.length > 0 ? (
                              sk.triggers.map((tr) => triggerLabel(tr, tx)).join(" · ")
                            ) : (
                              <span>{sk.mode === "slashOnly" ? tx("/Slash only") : tx("Auto (staged)")}</span>
                            )}
                          </td>
                          <td>{confidenceLabel(sk.confidence, unused, tx)}</td>
                          <td className={styles.numCell}>{sk.invocations}</td>
                          <td className={styles.monoCell}>
                            {sk.turnsUsed.length > 0 ? sk.turnsUsed.map((t) => `T${t}`).join(", ") : "—"}
                          </td>
                          <td>{sk.plugin ? sk.plugin.name : sk.source}</td>
                          <td>
                            <div className={styles.headActions}>
                              {sk.path && (
                                <Button
                                  variant="ghost"
                                  size="small"
                                  onClick={() => handleOpenFile(`${sk.path}/SKILL.md`)}
                                >
                                  <T>Open</T>
                                </Button>
                              )}
                              {unused && task.status !== "archived" && (
                                <Button
                                  variant="ghost"
                                  size="small"
                                  onClick={() =>
                                    void handleSkillMode(sk.name, sk.mode === "auto" ? "slashOnly" : "off")
                                  }
                                >
                                  {sk.mode === "auto" ? <T>/Slash</T> : <T>Off</T>}
                                </Button>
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
                        <tr key={`${pl.ecosystem}:${pl.id}`} className={unused ? styles.unusedRow : undefined}>
                          <td>{pl.name}</td>
                          <td>{ecosystemLabel(pl.ecosystem, tx)}</td>
                          <td>{confidenceLabel(pl.confidence, unused, tx)}</td>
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
            {ui.facet === "changes" && (
              <>
                <div className={styles.provenanceBanner}>
                  <span>
                    <T>
                      Files changed by the agent's completed edits or in the working copy during its turns, with the
                      turns and agents that changed them.
                    </T>
                  </span>
                </div>
                <table className={styles.table} data-testid="usage-changes-table">
                  <thead>
                    <tr>
                      <th>
                        <T>File</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Lines</T>
                      </th>
                      <th>
                        <T>Turns</T>
                      </th>
                      <th>
                        <T>Changed by</T>
                      </th>
                      <th>
                        <T>Action</T>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.changes.length === 0 ? (
                      <tr>
                        <td colSpan={5} className={styles.emptyPane}>
                          <T>The agent hasn't changed any files in this scope.</T>
                        </td>
                      </tr>
                    ) : (
                      report.changes.map((change) => (
                        <ChangeRowView
                          key={change.displayPath}
                          change={change}
                          report={report}
                          tx={tx}
                          onOpen={handleOpenFile}
                          onJumpToEntry={onJumpToEntry}
                          onOpenSubagent={onOpenSubagent}
                        />
                      ))
                    )}
                  </tbody>
                </table>
              </>
            )}
            {ui.facet === "trace" && (
              <div className={styles.waterfall} data-testid="usage-waterfall">
                <div className={styles.wfHead}>
                  <span className={styles.wfTitle}>
                    <T>Trace Waterfall</T>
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
                  <div>
                    <div className={clsx(styles.wfRow, styles.wfAxis)}>
                      <span className={styles.wfName}>
                        <T>Name</T>
                      </span>
                      <span className={styles.wfTicks}>
                        {[0, 1, 2, 3, 4].map((i) => (
                          <span key={i} style={{ left: `${i * 25}%` }}>
                            {formatLatencyMs(Math.round((waterfallTotalMs * i) / 4))}
                          </span>
                        ))}
                      </span>
                      <span className={styles.wfDur}>
                        <T>Duration</T>
                      </span>
                    </div>
                    {report.waterfall.map((span) => (
                      <WaterfallRow
                        key={span.id}
                        span={span}
                        totalMs={waterfallTotalMs}
                        focus={ui.focusEntry != null && span.entryIndex === ui.focusEntry}
                        onClick={() => {
                          if (span.subagentId && onOpenSubagent) onOpenSubagent(span.subagentId);
                          else if (span.entryIndex != null && onJumpToEntry) onJumpToEntry(span.entryIndex);
                        }}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      ) : null}
    </section>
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
    <tr className={unused ? styles.unusedRow : undefined}>
      <td className={styles.monoCell} title={row.path}>
        {row.title}
      </td>
      <td>{memoryOpsLabel(row.ops, tx)}</td>
      <td>{confidenceLabel(row.confidence, unused, tx)}</td>
      <td className={styles.numCell}>{opsCount > 0 ? opsCount : "—"}</td>
      <td className={styles.numCell}>~{formatCompactTokens(row.approxTokens)}</td>
      <td>
        <Button variant="ghost" size="small" onClick={() => onOpen(row.path)}>
          <T>Open</T>
        </Button>
      </td>
    </tr>
  );
}

function ChangeRowView({
  change,
  report,
  tx,
  onOpen,
  onJumpToEntry,
  onOpenSubagent,
}: {
  change: FileChangeProvenance;
  report: SessionObservabilityReport;
  tx: ReturnType<typeof useTx>;
  onOpen: (path: string) => void;
  onJumpToEntry?: (entryIndex: number) => void;
  onOpenSubagent?: (subagentId: string) => void;
}) {
  const subagentTitle = (id: string) => report.subagents.find((s) => s.id === id)?.title ?? id;
  const { lastEntryIndex, lastSubagentId } = change;
  const showLatest =
    lastSubagentId != null && onOpenSubagent
      ? () => onOpenSubagent(lastSubagentId)
      : lastEntryIndex != null && onJumpToEntry
        ? () => onJumpToEntry(lastEntryIndex)
        : null;
  const changedBy = [
    ...change.providers.map(providerName),
    ...change.subagentIds.map((id) => formatMessage(tx("Subagent: {name}"), { name: subagentTitle(id) })),
  ];
  return (
    <tr>
      <td className={styles.monoCell} title={change.path}>
        {change.displayPath}
        {change.outsideEdit && (
          <span
            className={styles.changeNote}
            title={tx("Changed in the working copy during the turn, for example by a shell command.")}
          >
            <T>Changed outside an edit</T>
          </span>
        )}
      </td>
      <td className={clsx(styles.numCell, styles.lineCounts)}>
        <span className={styles.added}>+{change.added}</span> <span className={styles.removed}>−{change.removed}</span>
      </td>
      <td className={styles.monoCell}>{change.turns.map((t) => `T${t}`).join(", ")}</td>
      <td>{changedBy.join(", ")}</td>
      <td>
        <div className={styles.headActions}>
          <Button variant="ghost" size="small" onClick={() => onOpen(change.path)}>
            <T>Open</T>
          </Button>
          {showLatest && (
            <Button
              variant="ghost"
              size="small"
              title={tx("Show the latest change in the session")}
              onClick={showLatest}
            >
              <T>Show</T>
            </Button>
          )}
        </div>
      </td>
    </tr>
  );
}

function WaterfallRow({
  span,
  totalMs,
  focus,
  onClick,
}: {
  span: TraceSpan;
  totalMs: number;
  focus: boolean;
  onClick: () => void;
}) {
  const row = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focus) return;
    // Let the editor finish activating its pane before moving focus into the trace.
    const frame = requestAnimationFrame(() => {
      row.current?.focus({ preventScroll: true });
      row.current?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus]);
  const leftPct = Math.min(100, (span.offsetMs / totalMs) * 100);
  const totalWidthPct = Math.min(100 - leftPct, (span.durationMs / totalMs) * 100);
  const waitRatio = span.durationMs > 0 ? Math.min(1, span.waitMs / span.durationMs) : 0;
  const waitWidthPct = totalWidthPct * waitRatio;
  const execWidthPct = totalWidthPct - waitWidthPct;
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
      disabled={span.entryIndex == null && !span.subagentId}
      ref={row}
      className={styles.wfRow}
      title={span.error ? `${span.label} — ${span.error}` : span.label}
      onClick={onClick}
    >
      <span className={clsx(styles.wfName, span.depth > 0 && styles.wfNameIndent)}>
        {span.depth > 0 ? `↳ ${span.label}` : span.label}
      </span>
      <span className={styles.wfTrack} aria-hidden>
        {waitWidthPct > 0 && (
          <span
            className={clsx(styles.wfBar, styles.swatchWait)}
            style={{ left: `${leftPct}%`, width: `${waitWidthPct}%` }}
          />
        )}
        {waitRatio < 1 && (
          <span
            className={clsx(styles.wfBar, barClass)}
            style={{ left: `min(${leftPct + waitWidthPct}%, 100% - 3px)`, width: `${execWidthPct}%` }}
          />
        )}
      </span>
      <span className={clsx(styles.wfDur, span.status === "failed" && styles.dangerText)}>
        {formatLatencyMs(span.durationMs)}
      </span>
    </button>
  );
}
