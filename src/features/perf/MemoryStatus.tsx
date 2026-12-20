/**
 * Memory indicator ("OpenIDEA 560M") with a details popup. Unlike IDEA's JVM heap
 * there is no maximum to measure headroom against, so the widget shows the
 * footprint of OpenIDEA's own processes and no fill bar; the popup breaks down
 * OpenIDEA, language servers and other processes.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { BarButton, Button, Icon, IconButton, Popup, T, tooltipAttrs } from "@/ui";
import { executeAction } from "@/platform/actions";
import { call, commands, isTauri, type AppMetrics } from "@/platform/ipc";
import { formatBytes, formatCount, formatMs, formatSize, formatUptime } from "./format";
import {
  applyPinnedOrder,
  indicatorLabel,
  indicatorTooltip,
  memorySections,
  processAriaSort,
  summarizeMemory,
  type BreakdownChild,
  type BreakdownRow,
  type ProcessSort,
  type ProcessSortKey,
} from "./memory";
import { usePinnedProcessOrder, useProcessSort } from "./useProcessSort";
import { startPolling } from "./poll";
import { METRICS_INTERVAL_MS, refreshMetrics, usePerf } from "./store";
import styles from "./perf.module.css";
import { tx } from "@/platform/i18n";

const MEMORY_PROCESS_SORT_KEY = "openidea.perf.processSort";
const DEFAULT_MEMORY_SORT: ProcessSort = { key: "memory", direction: "desc" };
const MEMORY_SORT_KEYS: readonly ProcessSortKey[] = ["cpu", "memory"];

/** Status bar widget id (hidden by default, toggled from the status bar context menu). */
export const MEMORY_WIDGET = { id: "perf.memory", title: "Memory Indicator", defaultVisible: false } as const;

export function MemoryStatus() {
  const metrics = usePerf((s) => s.metrics);
  const open = usePerf((s) => s.popupOpen);
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!isTauri()) return;
    return startPolling(() => void refreshMetrics(), { intervalMs: METRICS_INTERVAL_MS });
  }, []);
  useEffect(() => {
    if (open) void refreshMetrics();
  }, [open]);

  if (!metrics) return null;
  const summary = summarizeMemory(metrics);
  const label = indicatorLabel(summary);
  const tooltip = indicatorTooltip(summary);
  return (
    <>
      <BarButton
        ref={ref}
        className={styles.indicator}
        aria-expanded={open}
        aria-label={tx`Memory: ${tooltip}`}
        tooltip={tooltip}
        onClick={() => usePerf.setState({ popupOpen: !open })}
      >
        {label}
      </BarButton>
      <Popup
        open={open}
        anchor={ref}
        placement="top-end"
        offset={6}
        onClose={() => usePerf.setState({ popupOpen: false })}
        aria-label="Memory and diagnostics"
      >
        <MemoryDetails metrics={metrics} />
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

export function MemoryDetails({ metrics: m }: { metrics: AppMetrics }) {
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
  const currentGroupKeys = useMemo(() => {
    const groups: Record<string, readonly string[]> = {};
    for (const sec of sortedSections) groups[sec.title] = sec.rows.map((r) => r.key);
    return groups;
  }, [sortedSections]);
  const { pinnedGroups, listHandlers } = usePinnedProcessOrder(sort, currentGroupKeys);
  const sections = useMemo(
    () =>
      pinnedGroups
        ? sortedSections.map((sec) => ({
            ...sec,
            rows: applyPinnedOrder(sec.rows, pinnedGroups[sec.title], (r) => r.key),
          }))
        : sortedSections,
    [sortedSections, pinnedGroups],
  );
  return (
    <div className={styles.panel}>
      <div className={clsx(styles.header, styles.columns)} role="row">
        <span className={styles.groupTitle}>{tx("Memory & Diagnostics")}</span>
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
      </div>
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
