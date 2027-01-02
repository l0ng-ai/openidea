import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { t, tx } from "@/platform/i18n";
import {
  call,
  commands,
  isTauri,
  type DevContainerResourceStatus,
  type HostMetrics,
  type HostProcess,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { BarButton, Button, Dialog, Icon, IconButton, Popup, showContextMenu, T, tooltipAttrs } from "@/ui";
import { formatBytes, formatMs, formatPercent, formatSize, formatUptime } from "@/features/perf/format";
import {
  applyPinnedOrder,
  applyPinnedSections,
  memorySections,
  processAriaSort,
  sectionOrderKeys,
  sortProcessEntries,
  type BreakdownChild,
  type BreakdownRow,
  type ProcessSort,
} from "@/features/perf/memory";
import { usePinnedProcessOrder, useProcessSort } from "@/features/perf/useProcessSort";
import { startPolling } from "@/features/perf/poll";
import {
  formatCpuLimit,
  formatMemoryLimit,
  formatPendingLimitRemoval,
  limitSourceLabel,
  openDevContainerConfig,
  resolveDevContainerLimits,
  type DevContainerLimitAction,
} from "@/workbench/devcontainerResources";
import { openChangeLimitsDialog } from "./ChangeLimitsDialog";
import { remoteBadge } from "./RemoteStatus";
import {
  canMonitorRemoteHost,
  compactResourceText,
  diskUsedBytes,
  diskUsedPercent,
  endRemoteProcess,
  formatRate,
  memoryPercent,
  refreshRemoteResources,
  REMOTE_DASHBOARD_POLL_MS,
  REMOTE_METRICS_POLL_MS,
  resourceTooltip,
  sparklineGeometry,
  summarizePressure,
  useRemoteResources,
  type PressureLevel,
  type ResourceSample,
} from "./resources";
import styles from "./RemoteResources.module.css";

const SPARK_W = 176;
const SPARK_H = 28;
const MIN_NET_CEILING_BPS = 256 * 1024;
const MIN_DISK_CEILING_BPS = 512 * 1024;
const REMOTE_PROCESS_SORT_KEY = "openidea.remote.processSort";
const DEFAULT_REMOTE_SORT: ProcessSort = { key: "cpu", direction: "desc" };
const EXTERNAL_GROUP_KEY = "__external__";

function barHeightPercent(percent: number | null): string {
  if (percent == null || !Number.isFinite(percent) || percent <= 0) return "0%";
  return `${Math.min(100, Math.max(15, Math.round(percent)))}%`;
}

function fillLevelClass(level: PressureLevel): string | undefined {
  if (level === "danger") return styles.meterFillDanger;
  if (level === "warn") return styles.meterFillWarn;
  return undefined;
}

function sparkLevelClass(level: PressureLevel): string | undefined {
  if (level === "danger") return styles.sparkDanger;
  if (level === "warn") return styles.sparkWarn;
  return undefined;
}

function Sparkline({
  values,
  level = "normal",
  fixedMax,
  minCeiling,
}: {
  values: ReadonlyArray<number | null>;
  level?: PressureLevel;
  fixedMax?: number;
  minCeiling?: number;
}) {
  const paths = sparklineGeometry(values, SPARK_W, SPARK_H, { fixedMax, minCeiling });
  return (
    <svg
      className={clsx(styles.sparkline, sparkLevelClass(level))}
      viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {paths && (
        <>
          <path className={styles.sparkArea} d={paths.area} />
          <path className={styles.sparkStroke} d={paths.line} />
        </>
      )}
    </svg>
  );
}

export function RemoteResources() {
  const session = useRemote((s) => s.session);
  const lost = useRemote((s) => s.lost !== null);
  const metrics = useRemoteResources((s) => s.metrics);
  const devContainerResources = useRemoteResources((s) => s.devContainerResources);
  const rttMs = useRemoteResources((s) => s.rttMs);
  const history = useRemoteResources((s) => s.history);
  const open = useRemoteResources((s) => s.popupOpen);
  const ref = useRef<HTMLButtonElement>(null);

  const active = Boolean(session && !lost && canMonitorRemoteHost(session));

  useEffect(() => {
    if (!isTauri() || !active) return;
    const intervalMs = open ? REMOTE_DASHBOARD_POLL_MS : REMOTE_METRICS_POLL_MS;
    return startPolling(() => void refreshRemoteResources(open), { intervalMs });
  }, [active, open]);

  if (!active || !session) return null;

  const devStatus = session.target.kind === "devContainer" ? devContainerResources : null;
  const devLimits = resolveDevContainerLimits(devStatus);
  const devFolder = session.target.kind === "devContainer" ? session.target.folder : null;
  const pressure = summarizePressure(metrics, rttMs);
  const memPct = memoryPercent(metrics);
  const tooltip = resourceTooltip(metrics, rttMs, devStatus);
  const compact = compactResourceText(metrics, devStatus);

  const openRemoteLimitsDialog = async () => {
    if (session.target.kind !== "devContainer") return;
    useRemoteResources.setState({ popupOpen: false });
    let current = devStatus;
    if (!current && typeof commands.remoteDevcontainerResources === "function") {
      current = await call(commands.remoteDevcontainerResources()).catch(() => null);
    }
    if (!current) return;
    const updated = await openChangeLimitsDialog({
      containerName: current.container?.name ?? remoteBadge(session),
      status: current,
      currentMemoryUsageBytes: metrics?.memoryUsedBytes ?? null,
      onApply: (cpus, memoryBytes) => call(commands.remoteDevcontainerSetLimits(cpus, memoryBytes)),
    });
    if (updated) {
      useRemoteResources.setState({ devContainerResources: updated, error: null });
      void refreshRemoteResources(true);
    }
  };

  const devLimitActions: DevContainerLimitAction[] | undefined =
    session.target.kind === "devContainer" && (devStatus?.container?.running ?? true)
      ? [
          {
            id: "changeLimits",
            label: tx("Change Limits…"),
            run: openRemoteLimitsDialog,
          },
        ]
      : undefined;

  return (
    <>
      <BarButton
        ref={ref}
        className={clsx(
          styles.pill,
          pressure.level === "warn" && styles.levelWarn,
          pressure.level === "danger" && styles.levelDanger,
        )}
        data-no-tooltip=""
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={tx`Remote host resources: ${tooltip}`}
        tooltip={tooltip}
        onClick={() => useRemoteResources.setState({ popupOpen: !open })}
        onContextMenu={(e) => {
          e.preventDefault();
          showContextMenu(e, [
            { kind: "action", action: "remote.showResources" },
            ...(session.target.kind === "devContainer"
              ? [
                  {
                    label: tx("Change Limits…"),
                    run: () => void openRemoteLimitsDialog(),
                  },
                ]
              : []),
            ...(devLimits?.configPath
              ? [
                  {
                    label: tx("Open Dev Container Configuration"),
                    run: () => void openDevContainerConfig(devLimits.configPath!, devFolder),
                  },
                ]
              : []),
            { kind: "action", action: "remote.reloadEnvironment" },
            { kind: "separator" },
            { kind: "action", action: "remote.disconnect" },
            { kind: "action", action: "remote.stopBackend" },
          ]);
        }}
      >
        <span className={styles.meter} aria-hidden="true">
          <span className={styles.meterTrack}>
            <span
              className={clsx(styles.meterFill, fillLevelClass(pressure.cpuLevel))}
              style={{ height: barHeightPercent(metrics?.cpuPercent ?? null) }}
            />
          </span>
          <span className={styles.meterTrack}>
            <span
              className={clsx(styles.meterFill, fillLevelClass(pressure.memoryLevel))}
              style={{ height: barHeightPercent(memPct) }}
            />
          </span>
        </span>
        <span className={styles.pillText}>{compact}</span>
        {pressure.netSaturated && (
          <span className={clsx(styles.badge, pressure.rttLevel === "danger" && styles.badgeDanger)}>
            {pressure.rttLevel !== "normal" && rttMs != null ? formatMs(rttMs) : <T>Net</T>}
          </span>
        )}
        {pressure.diskSaturated && (
          <span className={clsx(styles.badge, pressure.diskLevel === "danger" && styles.badgeDanger)}>
            <T>Disk</T>
          </span>
        )}
      </BarButton>
      <Popup
        open={open}
        anchor={ref}
        placement="top-start"
        offset={6}
        onClose={() => useRemoteResources.setState({ popupOpen: false })}
        aria-label="Remote Host Resources"
      >
        <RemoteResourcesDashboard
          hostLabel={remoteBadge(session)}
          metrics={metrics}
          devContainerResources={devStatus}
          localFolder={devFolder}
          extraLimitActions={devLimitActions}
          rttMs={rttMs}
          history={history}
        />
      </Popup>
    </>
  );
}

interface EndTarget {
  label: string;
  pid: number;
  processes: number;
}

function DevContainerStorage() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    void call(commands.remoteDevcontainerStorage(null, false)).then(
      (value) => {
        if (active) setEnabled(value);
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  async function update(next: boolean | null) {
    setBusy(true);
    setError(false);
    setConfirmRemoval(false);
    try {
      const value = await call(commands.remoteDevcontainerStorage(next, next === null));
      setEnabled(value);
      if (next === false && !value) setConfirmRemoval(true);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.limitsBar} role="group" aria-label={tx("Dev Container Storage")}>
      <div className={styles.limitsMeta}>
        <span className={styles.limitsTitle}>
          <T>Dev Container Storage</T>
        </span>
        <span>
          <T>
            Keep IDE data and sign-ins for Claude Code and Codex across rebuilds in Docker volumes on this machine.
            Changes apply to this configuration on the next rebuild.
          </T>
        </span>
        {error && (
          <span role="alert">
            <T>Could not access storage. Rebuild with storage off before removing volumes in use.</T>
          </span>
        )}
      </div>
      <div className={styles.limitsActions}>
        <Button size="small" disabled={busy || enabled === null} onClick={() => void update(!enabled)}>
          {enabled ? tx("Turn Off Storage") : tx("Turn On Storage")}
        </Button>
        {enabled === false && (
          <Button size="small" disabled={busy} onClick={() => setConfirmRemoval(true)}>
            <T>Remove Volumes…</T>
          </Button>
        )}
      </div>
      <Dialog
        open={confirmRemoval}
        blockWorkbenchShortcuts
        icon="warning"
        title={tx("Remove Dev Container Volumes?")}
        width={460}
        onClose={() => setConfirmRemoval(false)}
        buttons={[
          { label: tx("Remove Volumes"), onClick: () => void update(null) },
          { label: tx("Keep Volumes"), role: "cancel", autoFocus: true },
        ]}
      >
        <T>
          This permanently deletes saved IDE data and agent state for this configuration. If the volumes are in use,
          rebuild with storage off first.
        </T>
      </Dialog>
    </div>
  );
}

function ChildProcessRow({
  child,
  trusted,
  onRequestEnd,
}: {
  child: BreakdownChild;
  trusted: boolean;
  onRequestEnd: (target: EndTarget) => void;
}) {
  const detail = child.isSelf ? tx("self") : child.detail;
  const pid = tx`PID ${child.pid}`;
  const title = detail ? `${detail} · ${pid}` : pid;
  return (
    <div className={clsx(styles.processRow, styles.childRow)} {...tooltipAttrs(title, undefined, true)}>
      <span className={clsx(styles.rowLabel, styles.childLabel)}>
        {child.label}
        {detail && <span className={styles.detail}>{detail}</span>}
      </span>
      <span className={clsx(styles.metricCol, styles.childValue, styles.cpu)}>{child.cpu}</span>
      <span className={clsx(styles.metricCol, styles.childValue, styles.memory)}>{child.value}</span>
      <span className={styles.end}>
        {child.endable && trusted && (
          <IconButton
            icon="close"
            size="small"
            iconSize={14}
            aria-label={tx`End Process ${child.label}`}
            title={tx`End Process ${child.label} (PID ${child.pid})`}
            onClick={() => onRequestEnd({ label: child.label, pid: child.pid, processes: 1 })}
          />
        )}
      </span>
    </div>
  );
}

function ProcessRow({
  row,
  trusted,
  expanded,
  onToggle,
  onRequestEnd,
}: {
  row: BreakdownRow;
  trusted: boolean;
  expanded: boolean;
  onToggle: (pid: number) => void;
  onRequestEnd: (target: EndTarget) => void;
}) {
  const title = row.processes > 1 ? tx`PID ${row.pid} · ${row.processes} processes` : tx`PID ${row.pid}`;
  const expandable = row.children.length > 0;
  return (
    <>
      <div
        className={clsx(styles.processRow, expandable ? styles.expandableRow : styles.indented)}
        {...tooltipAttrs(title, undefined, true)}
      >
        {expandable ? (
          <button
            type="button"
            className={styles.expandToggle}
            aria-expanded={expanded}
            aria-label={expanded ? tx`Collapse ${row.label}` : tx`Expand ${row.label}`}
            onClick={() => onToggle(row.pid)}
          >
            <span className={styles.chevron} aria-hidden="true">
              <Icon name={expanded ? "chevron-down" : "chevron-right"} size={12} />
            </span>
            <span className={styles.rowLabel}>
              {row.label}
              {row.detail && <span className={styles.detail}>{row.detail}</span>}
            </span>
            {row.processes > 1 && (
              <span className={styles.procCount} aria-hidden="true">
                +{row.processes - 1}
              </span>
            )}
          </button>
        ) : (
          <span className={styles.rowLabel}>
            {row.label}
            {row.detail && <span className={styles.detail}>{row.detail}</span>}
          </span>
        )}
        <span className={clsx(styles.metricCol, styles.cpu)}>{row.cpu}</span>
        <span className={clsx(styles.metricCol, styles.memory)}>{row.value}</span>
        <span className={styles.end}>
          {row.endable && trusted && (
            <IconButton
              icon="close"
              size="small"
              iconSize={14}
              aria-label={tx`End Process ${row.label}`}
              title={tx`End Process ${row.label} (PID ${row.pid})`}
              onClick={() => onRequestEnd({ label: row.label, pid: row.pid, processes: row.processes })}
            />
          )}
        </span>
      </div>
      {expandable && expanded && (
        <>
          {row.children.map((child) => (
            <ChildProcessRow key={child.pid} child={child} trusted={trusted} onRequestEnd={onRequestEnd} />
          ))}
          {row.hiddenChildren > 0 && (
            <div className={styles.moreRow}>
              {(() => {
                const count = row.hiddenChildren;
                return count === 1 ? tx("1 other process") : tx`${count} other processes`;
              })()}
            </div>
          )}
        </>
      )}
    </>
  );
}

function ExternalProcessRow({ proc }: { proc: HostProcess }) {
  return (
    <div className={clsx(styles.processRow, styles.indented)} {...tooltipAttrs(tx`PID ${proc.pid}`, undefined, true)}>
      <span className={styles.rowLabel}>{proc.name}</span>
      <span className={clsx(styles.metricCol, styles.cpu)}>{formatPercent(proc.cpuPercent)}</span>
      <span className={clsx(styles.metricCol, styles.memory)}>{formatSize(proc.memoryBytes)}</span>
      <span className={styles.end} />
    </div>
  );
}

export function RemoteResourcesDashboard({
  hostLabel,
  metrics: m,
  devContainerResources,
  localFolder,
  extraLimitActions,
  rttMs,
  history,
}: {
  hostLabel: string;
  metrics: HostMetrics | null;
  devContainerResources?: DevContainerResourceStatus | null;
  localFolder?: string | null;
  extraLimitActions?: ReadonlyArray<DevContainerLimitAction>;
  rttMs: number | null;
  history: ReadonlyArray<ResourceSample>;
}) {
  const error = useRemoteResources((s) => s.error);
  const trusted = useProject((s) => s.project?.trusted !== false);
  const [confirmingRow, setConfirmingRow] = useState<EndTarget | null>(null);
  const [expandedPids, setExpandedPids] = useState<ReadonlySet<number>>(() => new Set());
  const toggleRow = (pid: number) => {
    setExpandedPids((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });
  };
  const [sort, onSort] = useProcessSort(REMOTE_PROCESS_SORT_KEY, DEFAULT_REMOTE_SORT);
  const pressure = summarizePressure(m, rttMs);
  const memPct = memoryPercent(m);
  const diskPct = diskUsedPercent(m);
  const sortedSections = useMemo(() => memorySections(m?.processes ?? [], sort), [m?.processes, sort]);
  const sortedExternal = useMemo(
    () =>
      sortProcessEntries(m?.externalProcesses ?? [], sort, (p) => ({
        name: p.name,
        cpuPercent: p.cpuPercent,
        bytes: p.memoryBytes,
        pid: p.pid,
      })),
    [m?.externalProcesses, sort],
  );
  const currentGroupKeys = useMemo(() => {
    const groups = sectionOrderKeys(sortedSections);
    if (sortedExternal.length > 0) groups[EXTERNAL_GROUP_KEY] = sortedExternal.map((p) => String(p.pid));
    return groups;
  }, [sortedSections, sortedExternal]);
  const { pinnedGroups, listHandlers } = usePinnedProcessOrder(sort, currentGroupKeys);
  const sections = useMemo(() => applyPinnedSections(sortedSections, pinnedGroups), [sortedSections, pinnedGroups]);
  const external = useMemo(
    () =>
      pinnedGroups
        ? applyPinnedOrder(sortedExternal, pinnedGroups[EXTERNAL_GROUP_KEY], (p) => String(p.pid))
        : sortedExternal,
    [sortedExternal, pinnedGroups],
  );
  const devLimits = resolveDevContainerLimits(devContainerResources);
  const devCpuLimit = formatCpuLimit(devLimits?.cpus);
  const devMemLimit = formatMemoryLimit(devLimits?.memoryBytes);
  const devVmCpu = formatCpuLimit(devLimits?.dockerVmCpus);
  const devVmMem = formatMemoryLimit(devLimits?.dockerVmMemoryBytes);
  const devSource = devLimits ? limitSourceLabel(devLimits.source, devLimits.configPath) : null;
  const pendingRemovalText = formatPendingLimitRemoval(devLimits?.pendingLimitRemoval);

  const loadText =
    m?.loadAverage && m.loadAverage.every((v) => v != null)
      ? m.loadAverage.map((v) => v!.toFixed(2)).join(" · ")
      : null;
  const cpuCores = m?.cpuCores ?? 0;
  const cpuValue = m?.cpuPercent != null ? formatPercent(m.cpuPercent) : (devContainerResources?.usage?.cpuPerc ?? "–");
  const cpuSub = devCpuLimit
    ? loadText
      ? tx`Limit ${devCpuLimit} · load ${loadText}`
      : tx`Limit ${devCpuLimit}`
    : cpuCores <= 0
      ? devVmCpu
        ? tx`Docker VM ${devVmCpu}`
        : tx("Sampling…")
      : loadText
        ? cpuCores === 1
          ? tx`1 core · load ${loadText}`
          : tx`${cpuCores} cores · load ${loadText}`
        : cpuCores === 1
          ? tx("1 core")
          : tx`${cpuCores} cores`;

  const memValue =
    m?.memoryTotalBytes != null
      ? `${formatBytes(m.memoryUsedBytes)} / ${formatBytes(m.memoryTotalBytes)}`
      : devContainerResources?.usage?.memUsage
        ? devContainerResources.usage.memUsage
        : devMemLimit
          ? tx`Limit ${devMemLimit}`
          : formatSize(m?.memoryUsedBytes);
  const memAvail =
    m?.memoryTotalBytes != null && m.memoryUsedBytes != null
      ? Math.max(0, m.memoryTotalBytes - m.memoryUsedBytes)
      : null;
  const memSub =
    memPct != null && memAvail != null
      ? devSource
        ? tx`${formatPercent(memPct)} · ${formatSize(memAvail)} free · ${devSource}`
        : tx`${formatPercent(memPct)} · ${formatSize(memAvail)} free`
      : devContainerResources?.usage?.memPerc
        ? devSource
          ? `${devContainerResources.usage.memPerc} · ${devSource}`
          : devContainerResources.usage.memPerc
        : "–";

  const hasNetRates = m?.netRxBytesPerSec != null || m?.netTxBytesPerSec != null;
  const netTotal = hasNetRates ? (m?.netRxBytesPerSec ?? 0) + (m?.netTxBytesPerSec ?? 0) : null;
  const netValue = hasNetRates ? formatRate(netTotal) : "–";
  const netSub = hasNetRates
    ? `↓ ${formatBytes(m?.netRxBytesPerSec)}/s · ↑ ${formatBytes(m?.netTxBytesPerSec)}/s${rttMs != null ? ` · ${formatMs(rttMs)}` : ""}`
    : rttMs != null
      ? tx`SSH / RPC RTT ${formatMs(rttMs)}`
      : "–";

  const hasDiskIo = m?.diskReadBytesPerSec != null || m?.diskWriteBytesPerSec != null;
  const diskUsed = diskUsedBytes(m);
  const diskValue =
    diskUsed != null && m?.diskTotalBytes != null
      ? `${formatBytes(diskUsed)} / ${formatBytes(m.diskTotalBytes)}`
      : m?.diskAvailableBytes != null
        ? tx`${formatSize(m.diskAvailableBytes)} free`
        : "–";
  const diskIoText = hasDiskIo
    ? `R ${formatBytes(m?.diskReadBytesPerSec)}/s · W ${formatBytes(m?.diskWriteBytesPerSec)}/s`
    : null;
  const diskFree = formatBytes(m?.diskAvailableBytes);
  const diskFreeSize = formatSize(m?.diskAvailableBytes);
  const diskSub =
    diskIoText && m?.diskAvailableBytes != null
      ? tx`${diskFree} free · ${diskIoText}`
      : diskIoText
        ? diskIoText
        : diskPct != null && m?.diskAvailableBytes != null
          ? tx`${formatPercent(diskPct)} · ${diskFreeSize} free`
          : "–";

  return (
    <div className={styles.panel}>
      <div className={styles.header}>
        <div className={styles.hostInfo}>
          <span className={styles.hostTitle}>{hostLabel}</span>
          {m?.uptimeMs != null && <span className={styles.uptime}>{tx`up ${formatUptime(m.uptimeMs)}`}</span>}
        </div>
        {rttMs != null && (
          <span
            className={clsx(
              styles.rttBadge,
              pressure.rttLevel === "warn" && styles.rttWarn,
              pressure.rttLevel === "danger" && styles.rttDanger,
            )}
            title={tx("Round-trip latency to remote backend")}
          >
            {tx`RTT ${formatMs(rttMs)}`}
          </span>
        )}
      </div>

      <div className={styles.grid}>
        <div className={styles.card} role="group" aria-label={tx("CPU")}>
          <div className={styles.cardTop}>
            <span className={styles.cardTitle}>
              <T>CPU</T>
            </span>
            <span className={clsx(styles.cardValue, pressure.cpuLevel === "danger" && styles.levelDanger)}>
              {cpuValue}
            </span>
          </div>
          <span className={styles.cardSub}>{cpuSub}</span>
          <Sparkline values={history.map((s) => s.cpuPercent)} level={pressure.cpuLevel} fixedMax={100} />
        </div>

        <div className={styles.card} role="group" aria-label={tx("Memory")}>
          <div className={styles.cardTop}>
            <span className={styles.cardTitle}>
              <T>Memory</T>
            </span>
            <span className={clsx(styles.cardValue, pressure.memoryLevel === "danger" && styles.levelDanger)}>
              {memValue}
            </span>
          </div>
          <span className={styles.cardSub}>{memSub}</span>
          <Sparkline values={history.map((s) => s.memoryPercent)} level={pressure.memoryLevel} fixedMax={100} />
        </div>

        <div className={styles.card} role="group" aria-label={tx("Network")}>
          <div className={styles.cardTop}>
            <span className={styles.cardTitle}>
              <T>Network</T>
            </span>
            <span className={styles.cardValue}>{netValue}</span>
          </div>
          <span className={styles.cardSub}>{netSub}</span>
          <Sparkline
            values={history.map((s) => s.netBytesPerSec)}
            level={pressure.rttLevel}
            minCeiling={MIN_NET_CEILING_BPS}
          />
        </div>

        <div className={styles.card} role="group" aria-label={tx("Disk")}>
          <div className={styles.cardTop}>
            <span className={styles.cardTitle}>
              <T>Disk</T>
            </span>
            <span className={clsx(styles.cardValue, pressure.diskLevel === "danger" && styles.levelDanger)}>
              {diskValue}
            </span>
          </div>
          <span className={styles.cardSub}>{diskSub}</span>
          {hasDiskIo ? (
            <Sparkline
              values={history.map((s) => s.diskBytesPerSec)}
              level={pressure.diskLevel}
              minCeiling={MIN_DISK_CEILING_BPS}
            />
          ) : (
            <div className={styles.capacityTrack} aria-hidden="true">
              <div
                className={clsx(
                  styles.capacityFill,
                  pressure.diskLevel === "warn" && styles.capacityWarn,
                  pressure.diskLevel === "danger" && styles.capacityDanger,
                )}
                style={{ width: `${Math.round(diskPct ?? 0)}%` }}
              />
            </div>
          )}
        </div>
      </div>

      {trusted && localFolder && <DevContainerStorage key={localFolder} />}

      {devContainerResources?.oom?.oomKilled && (
        <div className={styles.oomAlert} role="alert">
          <span>{devContainerResources.oom.message}</span>
          {devContainerResources.oom.configPath && (
            <Button
              size="small"
              onClick={() => void openDevContainerConfig(devContainerResources.oom!.configPath!, localFolder)}
            >
              <T>Open Configuration</T>
            </Button>
          )}
        </div>
      )}

      {devLimits && (
        <div className={styles.limitsBar} role="group" aria-label={tx("Dev Container Limits")}>
          <div className={styles.limitsMeta}>
            <span className={styles.limitsTitle}>
              <T>Container Limits</T>
            </span>
            <span>
              {devCpuLimit
                ? tx`CPU: ${devCpuLimit}`
                : devVmCpu
                  ? tx`CPU: Unlimited (${devVmCpu} VM)`
                  : tx("CPU: Unlimited")}
              {" · "}
              {devMemLimit
                ? tx`Memory: ${devMemLimit}`
                : devVmMem
                  ? tx`Memory: Unlimited (${devVmMem} VM)`
                  : tx("Memory: Unlimited")}
              {devSource ? ` · ${devSource}` : ""}
            </span>
            {pendingRemovalText && <span>{pendingRemovalText}</span>}
          </div>
          <div className={styles.limitsActions}>
            {devLimits.configPath && (
              <Button size="small" onClick={() => void openDevContainerConfig(devLimits.configPath!, localFolder)}>
                <T>Open Configuration</T>
              </Button>
            )}
            {extraLimitActions?.map((action) => (
              <Button key={action.id} size="small" onClick={() => void action.run()}>
                {action.label}
              </Button>
            ))}
          </div>
        </div>
      )}

      {(sections.length > 0 || external.length > 0) && (
        <div className={styles.section}>
          <div className={styles.columns} role="row">
            <span
              role="columnheader"
              aria-sort={processAriaSort(sort, "name")}
              className={clsx(styles.columnsTitle, styles.sortCol, sort.key === "name" && styles.sorted)}
            >
              <button
                type="button"
                className={styles.sortButton}
                title={tx("Sort by Name")}
                onClick={() => onSort("name")}
              >
                <span className={styles.sortLabel}>
                  <T>Processes</T>
                </span>
                {sort.key === "name" && (
                  <Icon name={sort.direction === "desc" ? "chevron-down" : "chevron-up"} size={12} />
                )}
              </button>
            </span>
            <span
              role="columnheader"
              aria-sort={processAriaSort(sort, "cpu")}
              className={clsx(styles.cpu, styles.sortCol, styles.sortNumeric, sort.key === "cpu" && styles.sorted)}
            >
              <button
                type="button"
                className={styles.sortButton}
                title={tx("Sort by CPU")}
                onClick={() => onSort("cpu")}
              >
                {sort.key === "cpu" && (
                  <Icon name={sort.direction === "desc" ? "chevron-down" : "chevron-up"} size={12} />
                )}
                <span className={styles.sortLabel}>
                  <T>CPU</T>
                </span>
              </button>
            </span>
            <span
              role="columnheader"
              aria-sort={processAriaSort(sort, "memory")}
              className={clsx(
                styles.memory,
                styles.sortCol,
                styles.sortNumeric,
                sort.key === "memory" && styles.sorted,
              )}
            >
              <button
                type="button"
                className={styles.sortButton}
                title={tx("Sort by Memory")}
                onClick={() => onSort("memory")}
              >
                {sort.key === "memory" && (
                  <Icon name={sort.direction === "desc" ? "chevron-down" : "chevron-up"} size={12} />
                )}
                <span className={styles.sortLabel}>
                  <T>Memory</T>
                </span>
              </button>
            </span>
            <span className={styles.end} />
          </div>
          <div className={styles.processList} {...listHandlers}>
            {sections.map((sec) => (
              <div key={sec.title} role="group" aria-label={tx(sec.title)}>
                <div className={styles.groupRow}>
                  <span className={styles.groupTitle}>{tx(sec.title)}</span>
                  <span className={clsx(styles.metricCol, styles.cpu)}>{sec.cpu}</span>
                  <span className={clsx(styles.metricCol, styles.memory)}>{sec.total}</span>
                  <span className={styles.end} />
                </div>
                {sec.rows.map((r) => (
                  <ProcessRow
                    key={r.key}
                    row={r}
                    trusted={trusted}
                    expanded={expandedPids.has(r.pid)}
                    onToggle={toggleRow}
                    onRequestEnd={setConfirmingRow}
                  />
                ))}
              </div>
            ))}
            {external.length > 0 && (
              <div role="group" aria-label={tx("Other host processes")}>
                <div className={styles.groupRow}>
                  <span className={styles.groupTitle}>
                    <T>Other host processes</T>
                  </span>
                  <span className={clsx(styles.metricCol, styles.cpu)} />
                  <span className={clsx(styles.metricCol, styles.memory)} />
                  <span className={styles.end} />
                </div>
                {external.map((proc) => (
                  <ExternalProcessRow key={proc.pid} proc={proc} />
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {error && <div className={styles.error}>{error}</div>}

      <div className={styles.actions}>
        <Button size="small" onClick={() => void executeAction("remote.reloadEnvironment")}>
          <T>Reload Environment</T>
        </Button>
        <Button size="small" onClick={() => void executeAction("remote.stopBackend")}>
          <T>Stop Project</T>
        </Button>
      </div>

      <Dialog
        open={confirmingRow !== null}
        blockWorkbenchShortcuts
        icon="warning"
        title={tx("End Remote Process")}
        width={460}
        onClose={() => setConfirmingRow(null)}
        buttons={[
          {
            label: tx("End Process"),
            role: "default",
            autoFocus: true,
            onClick: () => {
              const target = confirmingRow;
              setConfirmingRow(null);
              if (target) void endRemoteProcess(target.pid);
            },
          },
          { label: t("common.cancel"), role: "cancel" },
        ]}
      >
        {confirmingRow &&
          (confirmingRow.processes > 1
            ? tx`End '${confirmingRow.label}' (PID ${confirmingRow.pid}) and its child processes on the remote host?`
            : tx`End '${confirmingRow.label}' (PID ${confirmingRow.pid}) on the remote host?`)}
      </Dialog>
    </div>
  );
}
