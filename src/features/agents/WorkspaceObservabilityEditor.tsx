/**
 * Level 2 — Workspace & Automation Agent Observability Editor Tab.
 * Aggregates usage across interactive tasks, swarms, and automations:
 * Dead-Weight Context Report (with 1-click disable), Reliability & Latency Hotspots,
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
import { Button, Icon, Spinner, T, copyText } from "@/ui";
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
    <div className={styles.workspacePage} data-testid="workspace-observability-editor">
      <div className={styles.workspaceToolbar}>
        <div className={styles.workspaceTitleGroup}>
          <Icon name="toolwindow-profiler" size={15} />
          <span className={styles.workspaceTitle}>
            <T>Agent Observability (Workspace)</T>
          </span>
          <span className={styles.chip}>
            <T>Local Ledger</T>
          </span>
        </div>

        <div className={styles.workspaceControls}>
          <div className={styles.segmented} role="tablist" aria-label={tx("Time range")}>
            {(
              [
                { id: "days7", label: tx("7d") },
                { id: "days30", label: tx("30d") },
                { id: "all", label: tx("All") },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={range === opt.id}
                className={clsx(styles.segBtn, range === opt.id && styles.segBtnActive)}
                onClick={() => setRange(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className={styles.segmented} role="tablist" aria-label={tx("Task kind")}>
            {(
              [
                { id: "all", label: tx("All Tasks") },
                { id: "interactive", label: tx("Interactive") },
                { id: "swarm", label: tx("Swarms") },
                { id: "automation", label: tx("Automations") },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={kind === opt.id}
                className={clsx(styles.segBtn, kind === opt.id && styles.segBtnActive)}
                onClick={() => setKind(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <Button
            size="small"
            icon="export"
            variant="primary"
            disabled={exporting}
            onClick={() => void handleExport(false)}
          >
            <T>Export OTel JSON</T>
          </Button>
          {report?.otlpConfigured && (
            <Button size="small" disabled={exporting} onClick={() => void handleExport(true)}>
              <T>Push OTLP</T>
            </Button>
          )}
          <Button size="small" icon="settings" onClick={() => void executeAction("file.settings", OBSERVABILITY_PAGE)}>
            <T>OTLP Settings…</T>
          </Button>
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
          {/* 5-Card KPI Strip */}
          <div className={styles.workspaceKpis} data-testid="workspace-kpi-strip">
            <div className={styles.kpiCard}>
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

            <div className={styles.kpiCard}>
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

            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>
                <T>Overall Error Rate</T>
              </span>
              <span
                className={clsx(
                  styles.kpiVal,
                  (report.errorRate ?? 0) >= 5 ? styles.dangerText : (report.errorRate ?? 0) > 0 && styles.warningText,
                )}
              >
                {report.errorRate ?? 0}% ({report.totalFailures})
              </span>
              <span className={styles.kpiSub}>
                <T>Across all scoped tool invocations</T>
              </span>
            </div>

            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>
                <T>Dead-Weight Context</T>
              </span>
              <span className={clsx(styles.kpiVal, report.deadWeight.length > 0 && styles.dangerText)}>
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

            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>
                <T>OTel Export Status</T>
              </span>
              <span className={clsx(styles.kpiVal, styles.successText)}>
                <T>Local JSON ready</T>
              </span>
              <span className={styles.kpiSub}>
                {report.otlpConfigured ? tx("OTLP push: Manual") : tx("OTLP push: Off (opt-in)")}
              </span>
            </div>
          </div>

          <div className={styles.workspaceGrid}>
            {/* Dead-Weight Context Report */}
            <section className={styles.panelCard} data-testid="dead-weight-panel">
              <div className={styles.panelHead}>
                <span>
                  <T>Dead-Weight Context Report</T>
                </span>
                <span className={styles.panelSub}>
                  <T>Attached with 0 invocations</T>
                </span>
              </div>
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
                        <td className={styles.monoCell}>{asset.name}</td>
                        <td>
                          <span className={styles.chip}>{deadWeightKindLabel(asset.kind, tx)}</span>
                        </td>
                        <td className={styles.numCell}>{asset.attachedTasks}</td>
                        <td className={clsx(styles.numCell, styles.warningText)}>
                          ~{formatCompactTokens(asset.estTokensPerTurn)}
                        </td>
                        <td>
                          <button
                            type="button"
                            className={styles.inlineAction}
                            disabled={busyAsset === asset.id}
                            onClick={() => void handleDisableDeadWeight(asset)}
                          >
                            {asset.kind === "skill" ? <T>Set /Slash Only</T> : <T>Disable</T>}
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </section>

            {/* Reliability & Latency Hotspots */}
            <section className={styles.panelCard} data-testid="hotspots-panel">
              <div className={styles.panelHead}>
                <span>
                  <T>Reliability &amp; Latency Hotspots</T>
                </span>
                <span className={styles.panelSub}>
                  <T>Sorted by failures &amp; p95</T>
                </span>
              </div>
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
                        <td className={styles.numCell}>{h.calls}</td>
                        <td
                          className={clsx(
                            styles.numCell,
                            (h.failRate ?? 0) >= 10
                              ? styles.dangerText
                              : (h.failRate ?? 0) > 0
                                ? styles.warningText
                                : styles.successText,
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
            </section>

            {/* Unified Plugin Impact */}
            <section className={clsx(styles.panelCard, styles.panelCardFull)} data-testid="workspace-plugins-panel">
              <div className={styles.panelHead}>
                <span>
                  <T>Unified Plugin &amp; Extension Usage Across Tasks</T>
                </span>
                <span className={styles.panelSub}>
                  <T>OpenIDEA Core MCP, IDE WASM Plugins &amp; Agent Bundles</T>
                </span>
              </div>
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
                        <td>
                          <strong>{pl.name}</strong>
                        </td>
                        <td>
                          <span className={clsx(styles.chip, pl.ecosystem !== "agentBundle" && styles.chipAccent)}>
                            {ecoLabel(pl.ecosystem, tx)}
                          </span>
                        </td>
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
            </section>
          </div>
        </div>
      ) : null}
    </div>
  );
}
