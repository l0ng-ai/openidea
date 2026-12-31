/**
 * Level 2 — Workspace & Automation Agent Observability Editor Tab.
 * Aggregates usage across interactive tasks, swarms, and automations:
 * Unused resources (with 1-click disable), Reliability & Latency Hotspots,
 * Unified Plugin Impact (Agent Bundles + IDE WASM + IDE Core), and OTel gen_ai.* export.
 */
import clsx from "clsx";
import { useCallback, useEffect, useState } from "react";
import type {
  AgentPluginEcosystem,
  DeadWeightAsset,
  DeadWeightAssetKind,
  WorkspaceObservabilityReport,
  WorkspaceTaskKindFilter,
  WorkspaceTimeRange,
} from "@/bindings";
import { executeAction } from "@/platform/actions";
import { formatMessage, useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { Button, IconButton, Select, Spinner, T, copyText } from "@/ui";
import { notifications, type EditorInput } from "@/workbench/contributions";
import { AGENT_PLUGINS_PAGE, OBSERVABILITY_PAGE } from "./model";
import {
  defaultObservabilityBackend,
  formatCompactTokens,
  formatLatencyMs,
  type ObservabilityBackend,
} from "./observabilityModel";
import styles from "./Observability.module.css";

function deadWeightKindLabel(kind: DeadWeightAssetKind, tx: ReturnType<typeof useTx>): string {
  switch (kind) {
    case "mcpServer":
      return tx("MCP Server");
    case "agentPlugin":
      return tx("Agent Bundle");
    case "ideWasmPlugin":
      return tx("IDE WASM");
    case "skill":
      return tx("Skill (Auto)");
  }
}

function ecoLabel(eco: AgentPluginEcosystem, tx: ReturnType<typeof useTx>): string {
  switch (eco) {
    case "ideCore":
      return tx("Built-in IDE");
    case "ideWasm":
      return tx("IDE WASM");
    case "agentBundle":
      return tx("Agent Bundle");
  }
}

export function WorkspaceObservabilityEditor({
  backend = defaultObservabilityBackend,
}: {
  input?: EditorInput;
  backend?: ObservabilityBackend;
}) {
  const tx = useTx();
  const [range, setRange] = useState<WorkspaceTimeRange>("days7");
  const [kind, setKind] = useState<WorkspaceTaskKindFilter>("all");
  const [report, setReport] = useState<WorkspaceObservabilityReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [busyAsset, setBusyAsset] = useState<string | null>(null);

  const load = useCallback(() => {
    let alive = true;
    setLoading((prev) => prev && !report);
    setError(null);
    void backend
      .workspaceReport({ range, kind })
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `report` intentionally omitted to avoid refresh loops
  }, [backend, range, kind]);

  useEffect(() => load(), [load]);

  const handleExport = async (pushOtlp: boolean) => {
    setExporting(true);
    try {
      const res = await backend.exportOtel(null, pushOtlp);
      await copyText(res.json);
      const rejectedSpans = res.otlpRejectedSpans ?? 0;
      if (pushOtlp && res.pushedToOtlp && rejectedSpans > 0) {
        notifications().notify({
          level: "warning",
          title: tx("Copied OTel JSON; collector rejected some spans"),
          body:
            res.otlpError ??
            formatMessage(tx("{count} spans rejected (HTTP {status})"), {
              count: rejectedSpans,
              status: res.otlpStatus ?? 200,
            }),
        });
      } else if (pushOtlp && res.otlpError) {
        notifications().notify({
          level: "warning",
          title: tx("Copied OTel JSON, but OTLP push failed"),
          body: res.otlpError,
        });
      } else if (pushOtlp && res.pushedToOtlp) {
        notifications().notify({
          level: "info",
          title: tx("Pushed OTel traces to OTLP endpoint"),
          body: formatMessage(tx("{count} spans exported (HTTP {status})"), {
            count: res.spanCount,
            status: res.otlpStatus ?? 200,
          }),
        });
      } else {
        notifications().notify({
          level: "info",
          title: tx("Copied OTel trace JSON"),
          body: formatMessage(tx("{count} spans copied in OpenTelemetry gen_ai.* format"), { count: res.spanCount }),
        });
      }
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

  const handleDisableDeadWeight = async (asset: DeadWeightAsset) => {
    setBusyAsset(asset.id);
    try {
      if (asset.kind === "mcpServer" && asset.disableTarget && isTauri()) {
        await call(commands.agentMcpSetEnabled(asset.disableTarget, false));
        notifications().notify({
          level: "info",
          title: tx("Disabled unused MCP server"),
          body: asset.name,
        });
        load();
      } else if (asset.kind === "skill" && asset.disableTarget && isTauri()) {
        await call(commands.agentSkillsSetMode(asset.disableTarget, "workspace", "slashOnly"));
        notifications().notify({
          level: "info",
          title: tx("Switched unused skill to /Slash only"),
          body: asset.name,
        });
        load();
      } else {
        void executeAction("file.settings", AGENT_PLUGINS_PAGE);
      }
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Couldn't disable asset"),
        body: String(e),
      });
    } finally {
      setBusyAsset(null);
    }
  };

  return (
    <div className={clsx(styles.usageEditor, styles.workspacePage)} data-testid="workspace-observability-editor">
      <div className={clsx(styles.head, styles.workspaceToolbar)}>
        <Select<WorkspaceTimeRange>
          variant="ghost"
          aria-label="Time range"
          value={range}
          onChange={setRange}
          options={[
            { value: "days7", label: tx("Last 7 days") },
            { value: "days30", label: tx("Last 30 days") },
            { value: "all", label: tx("All time") },
          ]}
        />
        <Select<WorkspaceTaskKindFilter>
          variant="ghost"
          aria-label="Task kind"
          value={kind}
          onChange={setKind}
          options={[
            { value: "all", label: tx("All Tasks") },
            { value: "interactive", label: tx("Interactive") },
            { value: "swarm", label: tx("Swarms") },
            { value: "automation", label: tx("Automations") },
          ]}
        />
        <div className={styles.headActions}>
          {report?.otlpConfigured && (
            <Button variant="ghost" size="small" disabled={exporting} onClick={() => void handleExport(true)}>
              <T>Push OTLP</T>
            </Button>
          )}
          <IconButton
            size="small"
            icon="export"
            title="Export OTel JSON"
            disabled={exporting}
            onClick={() => void handleExport(false)}
          />
          <IconButton
            size="small"
            icon="settings"
            title="OTLP Settings…"
            action="file.settings"
            actionArg={OBSERVABILITY_PAGE}
          />
        </div>
      </div>

      {loading && !report ? (
        <div className={styles.emptyPane}>
          <Spinner size={14} /> <T>Aggregating workspace agent telemetry…</T>
        </div>
      ) : error ? (
        <div className={styles.emptyPane} role="alert">
          {error}
        </div>
      ) : report ? (
        <div className={styles.workspaceScroll}>
          <div className={clsx(styles.kpiGrid, styles.workspaceKpis)} data-testid="workspace-kpi-strip">
            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>Observed Tasks / Turns</T>
              </span>
              <span className={styles.kpiVal}>
                {formatMessage(tx("{tasks} tasks · {turns} turns"), {
                  tasks: report.totalTasks,
                  turns: report.totalTurns,
                })}
              </span>
              <span className={styles.kpiSub}>
                {formatMessage(tx("{interactive} interactive · {swarm} swarm · {auto} auto"), {
                  interactive: report.interactiveTasks,
                  swarm: report.swarmTasks,
                  auto: report.automationTasks,
                })}
              </span>
            </div>

            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>Total Tool &amp; MCP Calls</T>
              </span>
              <span className={styles.kpiVal}>{report.totalCalls.toLocaleString()}</span>
              <span className={styles.kpiSub}>
                {formatMessage(tx("{ide} IDE MCP · {ext} Ext · {core} Core"), {
                  ide: report.ideMcpCalls,
                  ext: report.extMcpCalls,
                  core: report.builtinCalls,
                })}
              </span>
            </div>

            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>Overall Error Rate</T>
              </span>
              <span
                className={clsx(
                  styles.kpiVal,
                  (report.errorRate ?? 0) >= 5 ? styles.dangerText : (report.errorRate ?? 0) > 0 && styles.warningText,
                )}
              >
                {report.errorRate ?? 0}% ({report.totalFailures.toLocaleString()})
              </span>
              <span className={styles.kpiSub}>
                <T>Across all scoped tool invocations</T>
              </span>
            </div>

            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>Unused resources</T>
              </span>
              <span className={styles.kpiVal}>
                {formatMessage(tx("{count} unused assets"), { count: report.deadWeight.length })}
              </span>
              <span className={styles.kpiSub}>
                {report.reclaimableSchemaTokens > 0
                  ? formatMessage(tx("~{tokens} tok / turn reclaimable"), {
                      tokens: formatCompactTokens(report.reclaimableSchemaTokens),
                    })
                  : tx("All attached assets active")}
              </span>
            </div>

            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>
                <T>OTel Export Status</T>
              </span>
              <span className={styles.kpiVal}>
                <T>Local JSON ready</T>
              </span>
              <button
                type="button"
                className={styles.otlpStatusLink}
                onClick={() => void executeAction("agents.openOtlpSettings")}
              >
                {report.otlpConfigured ? tx("OTLP push: Manual") : tx("OTLP push: Off (opt-in)")}
              </button>
            </div>
          </div>

          <div className={styles.workspaceGrid}>
            {/* Unused resources */}
            <section className={styles.panel} data-testid="dead-weight-panel">
              <div className={styles.panelHead}>
                <span>
                  <T>Unused resources</T>
                </span>
                <span className={styles.panelSub}>
                  <T>Attached with 0 invocations</T>
                </span>
              </div>
              <div className={styles.tableScroll} tabIndex={0} role="region" aria-label={tx("Unused resources")}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>
                        <T>Asset</T>
                      </th>
                      <th>
                        <T>Kind</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Attached</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Tok / Turn</T>
                      </th>
                      <th>
                        <T>Action</T>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.deadWeight.length === 0 ? (
                      <tr>
                        <td colSpan={5} className={styles.emptyPane}>
                          <T>No dead-weight assets detected for the selected window.</T>
                        </td>
                      </tr>
                    ) : (
                      report.deadWeight.map((asset) => (
                        <tr key={`${asset.kind}:${asset.id}`}>
                          <td className={styles.assetName} title={asset.name}>
                            {asset.name}
                          </td>
                          <td>{deadWeightKindLabel(asset.kind, tx)}</td>
                          <td className={styles.numCell}>{asset.attachedTasks}</td>
                          <td className={styles.numCell}>~{formatCompactTokens(asset.estTokensPerTurn)}</td>
                          <td>
                            <Button
                              variant="ghost"
                              size="small"
                              disabled={busyAsset === asset.id}
                              onClick={() => void handleDisableDeadWeight(asset)}
                            >
                              {asset.kind === "skill" ? <T>Set /Slash Only</T> : <T>Disable</T>}
                            </Button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Reliability & Latency Hotspots */}
            <section className={styles.panel} data-testid="hotspots-panel">
              <div className={styles.panelHead}>
                <span>
                  <T>Tool errors and latency</T>
                </span>
                <span className={styles.panelSub}>
                  <T>Sorted by failures &amp; p95</T>
                </span>
              </div>
              <div className={styles.tableScroll} tabIndex={0} role="region" aria-label={tx("Tool errors and latency")}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>
                        <T>Tool / MCP</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Calls</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Fail %</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>p95</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Avg Wait</T>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.hotspots.length === 0 ? (
                      <tr>
                        <td colSpan={5} className={styles.emptyPane}>
                          <T>No tool calls recorded in this window.</T>
                        </td>
                      </tr>
                    ) : (
                      report.hotspots.map((h) => (
                        <tr key={h.key}>
                          <td className={styles.monoCell} title={h.displayName}>
                            {h.displayName}
                          </td>
                          <td className={styles.numCell}>{h.calls.toLocaleString()}</td>
                          <td
                            className={clsx(
                              styles.numCell,
                              (h.failRate ?? 0) >= 10
                                ? styles.dangerText
                                : (h.failRate ?? 0) > 0
                                  ? styles.warningText
                                  : undefined,
                            )}
                          >
                            {h.failRate ?? 0}%
                          </td>
                          <td className={styles.numCell}>{formatLatencyMs(h.p95Ms)}</td>
                          <td className={styles.numCell}>{h.avgWaitMs > 0 ? formatLatencyMs(h.avgWaitMs) : "0"}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Unified Plugin Impact */}
            <section className={clsx(styles.panel, styles.fullWidth)} data-testid="workspace-plugins-panel">
              <div className={styles.panelHead}>
                <span>
                  <T>Plugin usage</T>
                </span>
                <span className={styles.panelSub}>
                  <T>OpenIDEA Core MCP, IDE WASM Plugins &amp; Agent Bundles</T>
                </span>
              </div>
              <div className={styles.tableScroll} tabIndex={0} role="region" aria-label={tx("Plugin usage")}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>
                        <T>Plugin / Hub</T>
                      </th>
                      <th>
                        <T>Ecosystem</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Tasks Used</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Total Calls</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Errors</T>
                      </th>
                      <th className={styles.numCell}>
                        <T>Avg Latency</T>
                      </th>
                      <th>
                        <T>Share of Activity</T>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.plugins.length === 0 ? (
                      <tr>
                        <td colSpan={7} className={styles.emptyPane}>
                          <T>No plugin activity recorded across tasks in this window.</T>
                        </td>
                      </tr>
                    ) : (
                      report.plugins.map((pl) => (
                        <tr key={`${pl.ecosystem}:${pl.id}`}>
                          <td>{pl.name}</td>
                          <td>{ecoLabel(pl.ecosystem, tx)}</td>
                          <td className={styles.numCell}>
                            {pl.tasksUsed} / {pl.totalTasks}
                          </td>
                          <td className={styles.numCell}>{pl.totalCalls}</td>
                          <td className={clsx(styles.numCell, pl.errors > 0 && styles.dangerText)}>{pl.errors}</td>
                          <td className={styles.numCell}>{formatLatencyMs(pl.avgLatencyMs)}</td>
                          <td>
                            <span className={styles.shareBar} aria-hidden>
                              <span
                                className={styles.shareBarFill}
                                style={{ width: `${Math.min(100, pl.activitySharePct ?? 0)}%` }}
                              />
                            </span>
                            <span>{pl.activitySharePct ?? 0}%</span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      ) : null}
    </div>
  );
}
