/**
 * Memory indicator ("OpenIDEA 560M") with local host CPU/Memory sparklines,
 * disk headroom, and a process & diagnostics popup. Hidden by default so laptops
 * pay zero polling cost unless the user opts in via the status bar menu.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { BarButton, Button, Icon, IconButton, Popup, T, tooltipAttrs } from "@/ui";
import { executeAction } from "@/platform/actions";
import { call, commands, isTauri, type AppMetrics, type HostMetrics } from "@/platform/ipc";
import { formatBytes, formatCount, formatMs, formatPercent, formatSize, formatUptime } from "./format";
import {
  applyPinnedSections,
  indicatorLabel,
  memorySections,
  processAriaSort,
  sectionOrderKeys,
  summarizeMemory,
  type BreakdownChild,
  type BreakdownRow,
  type ProcessSort,
  type ProcessSortKey,
} from "./memory";
import {
  diskUsedBytes,
  diskUsedPercent,
  hasHostResourceData,
  localResourceTooltip,
  memoryPercent,
  sparklineGeometry,
  summarizeLocalPressure,
  type LocalResourceSample,
  type PressureLevel,
} from "./resources";
import { usePinnedProcessOrder, useProcessSort } from "./useProcessSort";
import { startPolling } from "./poll";
import { METRICS_INTERVAL_MS, METRICS_POPUP_INTERVAL_MS, refreshMetrics, usePerf } from "./store";
import styles from "./perf.module.css";
import { tx } from "@/platform/i18n";

const MEMORY_PROCESS_SORT_KEY = "openidea.perf.processSort";
const DEFAULT_MEMORY_SORT: ProcessSort = { key: "memory", direction: "desc" };
const MEMORY_SORT_KEYS: readonly ProcessSortKey[] = ["cpu", "memory"];

/** Status bar widget id (hidden by default, toggled from the status bar context menu). */
export const MEMORY_WIDGET = { id: "perf.memory", title: "Memory Indicator", defaultVisible: false } as const;

const SPARK_W = 166;
const SPARK_H = 26;
const EMPTY_HISTORY: ReadonlyArray<LocalResourceSample> = [];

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

function Sparkline({ values, level = "normal" }: { values: ReadonlyArray<number | null>; level?: PressureLevel }) {
  const paths = sparklineGeometry(values, SPARK_W, SPARK_H, { fixedMax: 100 });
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

export function MemoryStatus() {
  const metrics = usePerf((s) => s.metrics);
  const host = usePerf((s) => s.host);
  const history = usePerf((s) => s.history);
  const open = usePerf((s) => s.popupOpen);
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!isTauri()) return;
    const intervalMs = open ? METRICS_POPUP_INTERVAL_MS : METRICS_INTERVAL_MS;
    return startPolling(() => void refreshMetrics(), { intervalMs });
  }, [open]);

  if (!metrics) return null;
  const summary = summarizeMemory(metrics);
  const pressure = summarizeLocalPressure(host);
  const memPct = memoryPercent(host);
  const showMeter = host != null && (host.cpuPercent != null || memPct != null);
  const label = indicatorLabel(summary);
  const tooltip = localResourceTooltip(summary, host);
  return (
    <>
      <BarButton
        ref={ref}
        className={clsx(
          styles.indicator,
          pressure.level === "warn" && styles.levelWarn,
          pressure.level === "danger" && styles.levelDanger,
        )}
        aria-expanded={open}
        aria-label={tx`Memory: ${tooltip}`}
        tooltip={tooltip}
        onClick={() => usePerf.setState({ popupOpen: !open })}
      >
        {showMeter && (
          <span className={styles.meter} aria-hidden="true">
            <span className={styles.meterTrack}>
              <span
                className={clsx(styles.meterFill, fillLevelClass(pressure.cpuLevel))}
                style={{ height: barHeightPercent(host.cpuPercent) }}
              />
            </span>
            <span className={styles.meterTrack}>
              <span
                className={clsx(styles.meterFill, fillLevelClass(pressure.memoryLevel))}
                style={{ height: barHeightPercent(memPct) }}
              />
            </span>
          </span>
        )}
        <span className={styles.indicatorText}>{label}</span>
        {pressure.diskSaturated && (
          <span className={clsx(styles.badge, pressure.diskLevel === "danger" && styles.badgeDanger)}>
            <T>Disk</T>
          </span>
        )}
      </BarButton>
      <Popup
        open={open}
        anchor={ref}
        placement="top-end"
        offset={6}
        onClose={() => usePerf.setState({ popupOpen: false })}
        aria-label="Memory and diagnostics"
      >
        <MemoryDetails metrics={metrics} host={host} history={history} />
      </Popup>
    </>
  );
}

interface RowProps {
  label: string;
  detail?: string | null;
  value: string;
  title?: string;
  indented?: boolean;
}

function Row({ label, detail, value, title, indented }: RowProps) {
  return (
    <div className={clsx(styles.row, indented && styles.indented)} title={title}>
      <span className={styles.label}>
        {label}
        {detail && <span className={styles.detail}>{detail}</span>}
      </span>
      <span className={styles.value}>{value}</span>
    </div>
  );
}

async function endProcess(pid: number) {
  const error = await call(commands.endProcess(pid)).then(
    () => null,
    (e: unknown) => String(e),
  );
  await refreshMetrics();
  if (error) usePerf.setState({ error });
}

function ChildProcessRow({ child }: { child: BreakdownChild }) {
  const detail = child.isSelf ? tx("self") : child.detail;
  const pid = tx`PID ${child.pid}`;
  const title = detail ? `${detail} · ${pid}` : pid;
  return (
    <div className={clsx(styles.row, styles.processRow, styles.childRow)} {...tooltipAttrs(title, undefined, true)}>
      <span className={clsx(styles.label, styles.childLabel)}>
        {child.label}
        {detail && <span className={styles.detail}>{detail}</span>}
      </span>
      <span className={clsx(styles.value, styles.childValue, styles.cpu)}>{child.cpu}</span>
      <span className={clsx(styles.value, styles.childValue, styles.memory)}>{child.value}</span>
      <span className={styles.end}>
        {child.endable && (
          <IconButton
            icon="close"
            size="small"
            iconSize={14}
            aria-label={tx`End Process ${child.label}`}
            title={tx`End Process ${child.label} (PID ${child.pid})`}
            onClick={() => void endProcess(child.pid)}
          />
        )}
      </span>
    </div>
  );
}

function ProcessRow({
  row,
  expanded,
  onToggle,
}: {
  row: BreakdownRow;
  expanded: boolean;
  onToggle: (pid: number) => void;
}) {
  const pid = row.processes > 1 ? tx`PID ${row.pid} · ${row.processes} processes` : tx`PID ${row.pid}`;
  const title = row.detail ? `${row.detail} · ${pid}` : pid;
  const expandable = row.children.length > 0;
  return (
    <>
      <div
        className={clsx(styles.row, styles.processRow, expandable ? styles.expandableRow : styles.indented)}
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
            <span className={styles.label}>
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
          <span className={styles.label}>
            {row.label}
            {row.detail && <span className={styles.detail}>{row.detail}</span>}
          </span>
        )}
        <span className={clsx(styles.value, styles.cpu)}>{row.cpu}</span>
        <span className={clsx(styles.value, styles.memory)}>{row.value}</span>
        <span className={styles.end}>
          {row.endable && (
            <IconButton
              icon="close"
              size="small"
              iconSize={14}
              aria-label={tx`End Process ${row.label}`}
              title={tx`End Process ${row.label} (PID ${row.pid})`}
              onClick={() => void endProcess(row.pid)}
            />
          )}
        </span>
      </div>
      {expandable && expanded && (
        <>
          {row.children.map((child) => (
            <ChildProcessRow key={child.pid} child={child} />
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

export function MemoryDetails({
  metrics: m,
  host = null,
  history = EMPTY_HISTORY,
}: {
  metrics: AppMetrics;
  host?: HostMetrics | null;
  history?: ReadonlyArray<LocalResourceSample>;
}) {
  const error = usePerf((s) => s.error);
  const [expandedPids, setExpandedPids] = useState<ReadonlySet<number>>(() => new Set());
  const toggleRow = (pid: number) => {
    setExpandedPids((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });
  };
  const s = m.syntax;
  const summary = summarizeMemory(m);
  const [sort, onSort] = useProcessSort(MEMORY_PROCESS_SORT_KEY, DEFAULT_MEMORY_SORT, MEMORY_SORT_KEYS);
  const sortedSections = useMemo(() => memorySections(m.memory ?? [], sort), [m.memory, sort]);
  const currentGroupKeys = useMemo(() => sectionOrderKeys(sortedSections), [sortedSections]);
  const { pinnedGroups, listHandlers } = usePinnedProcessOrder(sort, currentGroupKeys);
  const sections = useMemo(() => applyPinnedSections(sortedSections, pinnedGroups), [sortedSections, pinnedGroups]);
  const showHost = hasHostResourceData(host);
  const pressure = summarizeLocalPressure(host);
  const memPct = memoryPercent(host);
  const diskUsed = diskUsedBytes(host);
  const diskPct = diskUsedPercent(host);

  const loadText =
    host?.loadAverage && host.loadAverage.every((v) => v != null)
      ? host.loadAverage.map((v) => v!.toFixed(2)).join(" · ")
      : null;
  const cpuCores = host?.cpuCores ?? 0;
  const cpuValue = host?.cpuPercent != null ? formatPercent(host.cpuPercent) : "–";
  const cpuSub =
    cpuCores <= 0
      ? tx("Sampling…")
      : loadText
        ? cpuCores === 1
          ? tx`1 core · load ${loadText}`
          : tx`${cpuCores} cores · load ${loadText}`
        : cpuCores === 1
          ? tx("1 core")
          : tx`${cpuCores} cores`;

  const memValue =
    host?.memoryTotalBytes != null
      ? `${formatBytes(host.memoryUsedBytes)} / ${formatBytes(host.memoryTotalBytes)}`
      : formatSize(host?.memoryUsedBytes);
  const memAvail =
    host?.memoryTotalBytes != null && host.memoryUsedBytes != null
      ? Math.max(0, host.memoryTotalBytes - host.memoryUsedBytes)
      : null;
  const memSub =
    memPct != null && memAvail != null ? tx`${formatPercent(memPct)} · ${formatSize(memAvail)} free` : "–";

  const diskValue =
    diskUsed != null && host?.diskTotalBytes != null
      ? `${formatBytes(diskUsed)} / ${formatBytes(host.diskTotalBytes)}`
      : null;

  const sortColumns = (
    <>
      <span
        role="columnheader"
        aria-sort={processAriaSort(sort, "cpu")}
        className={clsx(styles.cpu, styles.sortCol, sort.key === "cpu" && styles.sorted)}
      >
        <button type="button" className={styles.sortButton} title={tx("Sort by CPU")} onClick={() => onSort("cpu")}>
          {sort.key === "cpu" && <Icon name={sort.direction === "desc" ? "chevron-down" : "chevron-up"} size={12} />}
          <span className={styles.sortLabel}>
            <T>CPU</T>
          </span>
        </button>
      </span>
      <span
        role="columnheader"
        aria-sort={processAriaSort(sort, "memory")}
        className={clsx(styles.memory, styles.sortCol, sort.key === "memory" && styles.sorted)}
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
    </>
  );
  return (
    <div className={styles.panel}>
      {showHost ? (
        <>
          <div className={styles.topHeader}>
            <span className={styles.panelTitle}>{tx("Memory & Diagnostics")}</span>
            <span className={styles.uptime}>{tx`up ${formatUptime(m.uptimeMs)}`}</span>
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
              <span className={styles.cardSub} title={cpuSub}>
                {cpuSub}
              </span>
              <Sparkline values={history.map((pt) => pt.cpuPercent)} level={pressure.cpuLevel} />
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
              <Sparkline values={history.map((pt) => pt.memoryPercent)} level={pressure.memoryLevel} />
            </div>
          </div>

          {diskValue != null && host?.diskAvailableBytes != null && (
            <div className={styles.diskStrip} role="group" aria-label={tx("Disk")}>
              <div className={styles.diskTop}>
                <span className={styles.diskMeta}>
                  <span className={styles.cardTitle}>
                    <T>Disk</T>
                  </span>
                  <span className={styles.cardSub}>{tx`${formatSize(host.diskAvailableBytes)} free`}</span>
                </span>
                <span className={clsx(styles.cardValue, pressure.diskLevel === "danger" && styles.levelDanger)}>
                  {diskValue}
                </span>
              </div>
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
            </div>
          )}

          {sections.length > 0 && (
            <div className={clsx(styles.header, styles.columns, styles.processHeader)} role="row">
              <span className={styles.groupTitle}>
                <T>Processes</T>
              </span>
              {sortColumns}
            </div>
          )}
        </>
      ) : (
        <div className={clsx(styles.header, styles.columns)} role="row">
          <span className={styles.groupTitle}>{tx("Memory & Diagnostics")}</span>
          {sortColumns}
        </div>
      )}
      {sections.length > 0 && (
        <div className={styles.processList} {...listHandlers}>
          {sections.map((sec) => (
            <div key={sec.title} className={styles.section} aria-label={tx(sec.title)} role="group">
              <div className={clsx(styles.groupRow, styles.processRow)}>
                <span className={styles.groupTitle}>{tx(sec.title)}</span>
                <span className={clsx(styles.value, styles.cpu)}>{sec.cpu}</span>
                <span className={clsx(styles.value, styles.memory)}>{sec.total}</span>
                <span className={styles.end} />
              </div>
              {sec.rows.map((r) => (
                <ProcessRow key={r.key} row={r} expanded={expandedPids.has(r.pid)} onToggle={toggleRow} />
              ))}
            </div>
          ))}
        </div>
      )}
      <div className={styles.section}>
        <div className={styles.groupRow}>
          <span className={styles.groupTitle}>
            <T>Total</T>
          </span>
          <span className={styles.value}>{formatSize(summary.total)}</span>
        </div>
        <Row label="Physical memory" value={formatSize(m.totalMemoryBytes)} />
        {m.heapBytes != null && <Row label="Backend malloc in use" value={formatBytes(m.heapBytes)} />}
      </div>
      <div className={styles.section}>
        <Row label="Open documents" value={formatCount(m.openDocuments)} />
        <Row
          label={m.indexing ? "Index (indexing…)" : "Index"}
          value={`${formatCount(m.indexFiles)} files · ${formatCount(m.indexSymbols)} symbols`}
        />
        <Row label="Syntax trees" value={`${s.trees} / ${s.documents} docs · ${formatBytes(s.treeTextBytes)}`} />
        <Row
          label="Parses (hit / incr. / full)"
          value={`${formatCount(s.hits)} / ${formatCount(s.incrementalParses)} / ${formatCount(s.fullParses)}`}
        />
      </div>
      <div className={styles.section}>
        <Row label="Uptime" value={formatUptime(m.uptimeMs)} />
        <Row label="Process → main" value={formatMs(m.startup.processToMainMs)} />
        <Row label="Process → backend ready" value={formatMs(m.startup.processToSetupMs)} />
        <Row label="Backend set-up" value={formatMs(m.startup.setupMs)} />
        <Row label="Process → first IPC" value={formatMs(m.startup.firstIpcMs)} />
      </div>
      {error && <div className={styles.error}>{error}</div>}
      <div className={styles.actions}>
        <Button size="small" icon="trash" onClick={() => void executeAction("file.invalidateCaches")}>
          <T>Clear caches</T>
        </Button>
      </div>
    </div>
  );
}
