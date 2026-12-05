/**
 * Synchronized 2×2 time-series charts (CPU, Memory, Disk I/O, Network I/O)
 * embedded directly in Services › Docker › Container Dashboard › Resource Usage.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import clsx from "clsx";
import { tx, useTx } from "@/platform/i18n";
import { IconButton, SegmentedControl, Spinner, T } from "@/ui";
import {
  buildSegmentedPaths,
  deriveStatsSeries,
  formatBinaryBytes,
  formatDecimalBytes,
  formatLocalClock,
  formatPercentCompact,
  formatThroughputRate,
  niceAxisTicks,
  pressureForRatio,
  setStatsIoMode,
  setStatsMemoryScale,
  setStatsTimeWindow,
  summarizeValues,
  TIME_WINDOW_MS,
  useContainerStatsStore,
  type DerivedStatsPoint,
  type IoChartMode,
  type MemoryScaleMode,
  type PressureLevel,
  type StatsSample,
  type StatsTimeWindow,
} from "./containerStats";
import styles from "./Services.module.css";

const PLOT_PAD = { left: 58, right: 8, top: 6, bottom: 16 };
const MIN_CPU_CEILING = 20;
const MIN_MEM_CEILING = 64 * 1024 * 1024;
const MIN_IO_RATE_CEILING = 10_000;
const MIN_IO_TOTAL_CEILING = 1000;

const WINDOW_OPTIONS: ReadonlyArray<{ value: StatsTimeWindow; label: string }> = [
  { value: "1m", label: "1m" },
  { value: "5m", label: "5m" },
  { value: "15m", label: "15m" },
];

const IO_MODE_OPTIONS: ReadonlyArray<{ value: IoChartMode; label: string }> = [
  { value: "rate", label: "Rate" },
  { value: "total", label: "Total" },
];

const MEM_SCALE_OPTIONS: ReadonlyArray<{ value: MemoryScaleMode; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "limit", label: "Limit" },
];

interface ChartSeriesConfig {
  id: string;
  values: ReadonlyArray<number | null>;
  tone: "primary" | "secondary" | "warn" | "danger";
  dashed?: boolean;
  fill?: boolean;
}

interface MetricChartCardProps {
  title: string;
  primaryValue: string;
  primaryLevel?: PressureLevel;
  subText: string | null;
  legend?: ReadonlyArray<{ label: string; tone: "primary" | "secondary"; dashed?: boolean }>;
  points: readonly DerivedStatsPoint[];
  series: readonly ChartSeriesConfig[];
  ticks: readonly number[];
  formatTick: (v: number) => string;
  referenceLine?: { value: number; label: string; level?: PressureLevel } | null;
  activeIndex: number | null;
  onHoverIndex: (idx: number | null) => void;
}

function strokeClass(tone: ChartSeriesConfig["tone"]): string | undefined {
  switch (tone) {
    case "secondary":
      return styles.chartStrokeSecondary;
    case "warn":
      return styles.chartStrokeWarn;
    case "danger":
      return styles.chartStrokeDanger;
    default:
      return styles.chartStrokePrimary;
  }
}

function areaClass(tone: ChartSeriesConfig["tone"]): string | undefined {
  switch (tone) {
    case "secondary":
      return styles.chartAreaSecondary;
    case "warn":
      return styles.chartAreaWarn;
    case "danger":
      return styles.chartAreaDanger;
    default:
      return styles.chartAreaPrimary;
  }
}

function dotClass(tone: ChartSeriesConfig["tone"]): string | undefined {
  switch (tone) {
    case "secondary":
      return styles.chartDotSecondary;
    case "warn":
      return styles.chartDotWarn;
    case "danger":
      return styles.chartDotDanger;
    default:
      return styles.chartDotPrimary;
  }
}

function MetricChartCard({
  title,
  primaryValue,
  primaryLevel = "normal",
  subText,
  legend,
  points,
  series,
  ticks,
  formatTick,
  referenceLine,
  activeIndex,
  onHoverIndex,
}: MetricChartCardProps) {
  const txFn = useTx();
  const plotHostRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 300, h: 80 });

  useLayoutEffect(() => {
    const el = plotHostRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) setSize({ w, h });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const plotW = Math.max(1, size.w - PLOT_PAD.left - PLOT_PAD.right);
  const plotH = Math.max(1, size.h - PLOT_PAD.top - PLOT_PAD.bottom);
  const baselineY = PLOT_PAD.top + plotH;
  const maxTick = ticks[ticks.length - 1] ?? 1;

  const xMin = points.length > 0 ? points[0]!.sample.timestampMs : 0;
  const xMax = points.length >= 2 ? Math.max(points[points.length - 1]!.sample.timestampMs, xMin + 1000) : xMin + 1000;

  const xAtIndex = useCallback(
    (idx: number): number => {
      if (points.length <= 1) return PLOT_PAD.left + plotW;
      const ts = points[idx]!.sample.timestampMs;
      return PLOT_PAD.left + ((ts - xMin) / (xMax - xMin)) * plotW;
    },
    [points, plotW, xMin, xMax],
  );

  const yAtValue = useCallback(
    (v: number): number => {
      const ratio = maxTick > 0 ? Math.min(1, Math.max(0, v / maxTick)) : 0;
      return PLOT_PAD.top + plotH * (1 - ratio);
    },
    [maxTick, plotH],
  );

  const renderedSeries = useMemo(
    () =>
      series.map((s) => ({
        config: s,
        paths: buildSegmentedPaths(
          points.map((pt, idx) => {
            const val = s.values[idx] ?? null;
            return {
              x: xAtIndex(idx),
              y: val !== null && Number.isFinite(val) ? yAtValue(val) : null,
              gapBefore: pt.gapBefore,
            };
          }),
          baselineY,
        ),
      })),
    [series, points, xAtIndex, yAtValue, baselineY],
  );

  const xLabels = useMemo(() => {
    if (points.length === 0) return [];
    const spanMs = xMax - xMin;
    if (points.length === 1 || spanMs < 1000) {
      return [
        {
          x: PLOT_PAD.left + plotW,
          text: formatLocalClock(points[points.length - 1]!.sample.timestampMs),
          anchor: "end" as const,
        },
      ];
    }
    const maxSlots = plotW >= 320 ? 4 : 3;
    const distinctSeconds = Math.max(1, Math.floor(spanMs / 1000));
    const tickCount = Math.min(maxSlots, distinctSeconds + 1);
    const out: Array<{ x: number; text: string; anchor: "start" | "middle" | "end" }> = [];
    for (let i = 0; i < tickCount; i++) {
      const ratio = tickCount === 1 ? 1 : i / (tickCount - 1);
      const ts = Math.round(xMin + ratio * spanMs);
      const text = formatLocalClock(ts);
      if (out.length > 0 && out[out.length - 1]!.text === text) continue;
      const anchor = i === 0 ? "start" : i === tickCount - 1 ? "end" : "middle";
      out.push({ x: PLOT_PAD.left + ratio * plotW, text, anchor });
    }
    return out;
  }, [points, plotW, xMin, xMax]);

  const handlePointerMove = (e: PointerEvent<SVGSVGElement>) => {
    if (!points.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    if (px < PLOT_PAD.left - 4 || px > PLOT_PAD.left + plotW + 4) {
      onHoverIndex(null);
      return;
    }
    if (points.length === 1) {
      onHoverIndex(0);
      return;
    }
    const ratio = Math.min(1, Math.max(0, (px - PLOT_PAD.left) / plotW));
    const targetTs = xMin + ratio * (xMax - xMin);
    // Binary search nearest point by timestamp.
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid]!.sample.timestampMs < targetTs) lo = mid + 1;
      else hi = mid;
    }
    let best = lo;
    if (lo > 0) {
      const dPrev = Math.abs(points[lo - 1]!.sample.timestampMs - targetTs);
      const dCurr = Math.abs(points[lo]!.sample.timestampMs - targetTs);
      if (dPrev < dCurr) best = lo - 1;
    }
    onHoverIndex(best);
  };

  const showRefLine =
    referenceLine &&
    Number.isFinite(referenceLine.value) &&
    referenceLine.value > 0 &&
    referenceLine.value <= maxTick * 1.001;
  const refY = showRefLine ? yAtValue(referenceLine.value) : 0;

  const crosshairX =
    activeIndex !== null && activeIndex >= 0 && activeIndex < points.length ? xAtIndex(activeIndex) : null;

  return (
    <div className={styles.statsCard} role="group" aria-label={txFn(title)}>
      <div className={styles.statsCardTop}>
        <span className={styles.statsCardTitle}>{txFn(title)}</span>
        <span
          className={clsx(
            styles.statsCardValue,
            primaryLevel === "warn" && styles.statsValueWarn,
            primaryLevel === "danger" && styles.statsValueDanger,
          )}
        >
          {primaryValue}
        </span>
      </div>
      <div className={styles.statsCardSub}>
        <span className={styles.statsCardMeta} title={subText ?? undefined}>
          {subText ?? "\u00A0"}
        </span>
        {legend && legend.length > 0 && (
          <span className={styles.statsLegend} aria-hidden="true">
            {legend.map((item) => (
              <span key={item.label} className={styles.statsLegendItem}>
                <span
                  className={clsx(
                    styles.statsLegendSwatch,
                    item.tone === "secondary" ? styles.swatchSecondary : styles.swatchPrimary,
                    item.dashed && styles.swatchDashed,
                  )}
                />
                <span>{txFn(item.label)}</span>
              </span>
            ))}
          </span>
        )}
      </div>

      <div ref={plotHostRef} className={styles.statsPlotHost}>
        {points.length === 0 ? (
          <div className={styles.statsEmptyPlot}>
            <T>Collecting samples…</T>
          </div>
        ) : (
          <svg
            className={styles.statsSvg}
            width={size.w}
            height={size.h}
            role="img"
            aria-label={`${txFn(title)}: ${primaryValue}`}
            onPointerMove={handlePointerMove}
            onPointerLeave={() => onHoverIndex(null)}
          >
            {ticks.map((tickVal) => {
              const y = yAtValue(tickVal);
              return (
                <g key={tickVal}>
                  <line className={styles.chartGridLine} x1={PLOT_PAD.left} x2={PLOT_PAD.left + plotW} y1={y} y2={y} />
                  <text
                    className={styles.chartAxisLabel}
                    x={PLOT_PAD.left - 5}
                    y={y}
                    textAnchor="end"
                    dominantBaseline="middle"
                  >
                    {formatTick(tickVal)}
                  </text>
                </g>
              );
            })}

            {showRefLine && (
              <g>
                <line
                  className={clsx(
                    styles.chartRefLine,
                    referenceLine.level === "warn" && styles.chartRefWarn,
                    referenceLine.level === "danger" && styles.chartRefDanger,
                  )}
                  x1={PLOT_PAD.left}
                  x2={PLOT_PAD.left + plotW}
                  y1={refY}
                  y2={refY}
                />
                <text
                  className={styles.chartRefLabel}
                  x={PLOT_PAD.left + plotW - 2}
                  y={Math.max(PLOT_PAD.top + 8, refY - 3)}
                  textAnchor="end"
                >
                  {referenceLine.label}
                </text>
              </g>
            )}

            {renderedSeries.map(({ config, paths }) => (
              <g key={config.id}>
                {config.fill && paths.area && <path className={areaClass(config.tone)} d={paths.area} />}
                {paths.line && (
                  <path
                    className={clsx(
                      styles.chartStroke,
                      strokeClass(config.tone),
                      config.dashed && styles.chartStrokeDashed,
                    )}
                    d={paths.line}
                  />
                )}
                {paths.isolated.map((pt, i) => (
                  // oxlint-disable-next-line react/no-array-index-key -- isolated single-sample coordinates
                  <circle key={i} className={dotClass(config.tone)} cx={pt.x} cy={pt.y} r={2.5} />
                ))}
              </g>
            ))}

            {crosshairX !== null && activeIndex !== null && (
              <g>
                <line
                  className={styles.chartCrosshair}
                  x1={crosshairX}
                  x2={crosshairX}
                  y1={PLOT_PAD.top}
                  y2={baselineY}
                />
                {series.map((s) => {
                  const val = s.values[activeIndex] ?? null;
                  if (val === null || !Number.isFinite(val)) return null;
                  return (
                    <circle
                      key={s.id}
                      className={clsx(styles.chartCrosshairDot, dotClass(s.tone))}
                      cx={crosshairX}
                      cy={yAtValue(val)}
                      r={3}
                    />
                  );
                })}
              </g>
            )}

            {xLabels.map((lbl, idx) => (
              <text
                // oxlint-disable-next-line react/no-array-index-key -- evenly spaced axis tick slots
                key={idx}
                className={styles.chartAxisLabel}
                x={lbl.x}
                y={size.h - 3}
                textAnchor={lbl.anchor}
              >
                {lbl.text}
              </text>
            ))}
          </svg>
        )}
      </div>
    </div>
  );
}

export interface ContainerStatsChartsProps {
  bannerTitle?: React.ReactNode;
  statusMeta?: React.ReactNode;
  /** True when CPU% sums multiple containers without a known shared CPU cap. */
  multiContainer?: boolean;
  samples: readonly StatsSample[];
  running: boolean;
  paused: boolean;
  statsLoading: boolean;
  onTogglePause: () => void;
  onClear: () => void;
  onActiveTimestampChange?: (timestampMs: number | null) => void;
  cpuLimit: number | null;
  cpuLimitText: string | null;
  vmCpuText: string | null;
  memoryLimitBytes: number | null;
  memLimitText: string | null;
  vmMemText: string | null;
  sourceLabel: string | null;
  extraBannerActions?: React.ReactNode;
}

/**
 * Renders the `Resource Usage` section banner with inline chart controls plus the
 * responsive 2×2 synchronized metrics grid (CPU, Memory, Disk I/O, Network I/O).
 */
export function ContainerStatsCharts({
  bannerTitle,
  statusMeta,
  multiContainer = false,
  samples,
  running,
  paused,
  statsLoading,
  onTogglePause,
  onClear,
  onActiveTimestampChange,
  cpuLimit,
  cpuLimitText,
  vmCpuText,
  memoryLimitBytes,
  memLimitText,
  vmMemText,
  sourceLabel,
  extraBannerActions,
}: ContainerStatsChartsProps) {
  const txFn = useTx();
  const timeWindow = useContainerStatsStore((s) => s.timeWindow);
  const ioMode = useContainerStatsStore((s) => s.ioMode);
  const memoryScale = useContainerStatsStore((s) => s.memoryScale);

  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [keyboardIndex, setKeyboardIndex] = useState<number | null>(null);

  const { points } = useMemo(() => deriveStatsSeries(samples, TIME_WINDOW_MS[timeWindow]), [samples, timeWindow]);

  const notifyScrub = useCallback(
    (nextHover: number | null, nextKey: number | null) => {
      if (!onActiveTimestampChange) return;
      const idx = nextHover ?? nextKey;
      const ts = idx !== null && idx >= 0 && idx < points.length ? points[idx]!.sample.timestampMs : null;
      onActiveTimestampChange(ts);
    },
    [onActiveTimestampChange, points],
  );

  const handleHoverIndex = useCallback(
    (idx: number | null) => {
      setHoverIndex(idx);
      notifyScrub(idx, keyboardIndex);
    },
    [keyboardIndex, notifyScrub],
  );

  const handleTimeWindowChange = useCallback(
    (next: StatsTimeWindow) => {
      setHoverIndex(null);
      setKeyboardIndex(null);
      onActiveTimestampChange?.(null);
      setStatsTimeWindow(next);
    },
    [onActiveTimestampChange],
  );

  const rawActiveIndex = hoverIndex ?? keyboardIndex;
  const activeIndex =
    rawActiveIndex !== null && rawActiveIndex >= 0 && rawActiveIndex < points.length ? rawActiveIndex : null;
  const displayPoint = activeIndex !== null ? points[activeIndex]! : (points[points.length - 1] ?? null);
  const displaySample = displayPoint?.sample ?? null;

  const effectiveMemLimit =
    memoryLimitBytes && memoryLimitBytes > 0
      ? memoryLimitBytes
      : displaySample && displaySample.memLimitBytes > 0
        ? displaySample.memLimitBytes
        : 0;
  const hasMemoryLimit = effectiveMemLimit > 0;

  // CPU series & scaling
  const cpuValues = useMemo(() => points.map((p) => p.sample.cpuPercent), [points]);
  const cpuSummary = useMemo(() => summarizeValues(cpuValues), [cpuValues]);
  const cpuCapPct = cpuLimit && cpuLimit > 0 ? cpuLimit * 100 : null;
  const cpuCeiling = useMemo(() => {
    const peak = cpuSummary.peak ?? 0;
    let ceil = Math.max(MIN_CPU_CEILING, peak * 1.15);
    if (cpuCapPct && peak >= cpuCapPct * 0.6) ceil = Math.max(ceil, cpuCapPct);
    return ceil;
  }, [cpuSummary.peak, cpuCapPct]);
  const cpuTicks = useMemo(() => niceAxisTicks(cpuCeiling, 3, 10), [cpuCeiling]);
  const cpuPressureRatio = displaySample
    ? cpuCapPct
      ? (displaySample.cpuPercent / cpuCapPct) * 100
      : displaySample.onlineCpus
        ? (displaySample.cpuPercent / (displaySample.onlineCpus * 100)) * 100
        : multiContainer
          ? 0
          : displaySample.cpuPercent
    : 0;
  const cpuLevel = pressureForRatio(cpuPressureRatio);
  const cpuValueText = displaySample
    ? (displaySample.raw?.cpuPerc ?? formatPercentCompact(displaySample.cpuPercent))
    : "—";
  const cpuLimitMeta = cpuLimitText
    ? tx`Limit: ${cpuLimitText}`
    : vmCpuText
      ? tx`Unlimited (Docker VM: ${vmCpuText})`
      : null;
  const cpuSubParts: string[] = [];
  if (cpuSummary.peak !== null && cpuSummary.avg !== null && points.length >= 2) {
    const peak = formatPercentCompact(cpuSummary.peak);
    const avg = formatPercentCompact(cpuSummary.avg);
    cpuSubParts.push(tx`Peak ${peak} · Avg ${avg}`);
  }
  if (cpuLimitMeta) cpuSubParts.push(cpuLimitMeta);
  const cpuSubText = cpuSubParts.length > 0 ? cpuSubParts.join(" · ") : null;

  // Memory series & smart Auto vs Limit scaling
  const memValues = useMemo(() => points.map((p) => p.sample.memUsedBytes), [points]);
  const memSummary = useMemo(() => summarizeValues(memValues), [memValues]);
  const memCeiling = useMemo(() => {
    const peak = memSummary.peak ?? 0;
    if (effectiveMemLimit > 0 && (memoryScale === "limit" || peak >= effectiveMemLimit * 0.6)) {
      return Math.max(effectiveMemLimit, peak);
    }
    return Math.max(MIN_MEM_CEILING, peak * 1.25);
  }, [memSummary.peak, effectiveMemLimit, memoryScale]);
  const memTicks = useMemo(() => niceAxisTicks(memCeiling, 3, 1024), [memCeiling]);
  const memRatio = displaySample
    ? effectiveMemLimit > 0
      ? (displaySample.memUsedBytes / effectiveMemLimit) * 100
      : displaySample.memPercent
    : 0;
  const memLevel = pressureForRatio(memRatio);
  const memValueText = displaySample
    ? displaySample.raw?.memUsage
      ? `${displaySample.raw.memUsage} (${displaySample.raw.memPerc})`
      : effectiveMemLimit > 0
        ? `${formatBinaryBytes(displaySample.memUsedBytes)} / ${formatBinaryBytes(effectiveMemLimit)} (${formatPercentCompact(memRatio)})`
        : formatBinaryBytes(displaySample.memUsedBytes)
    : "—";
  const memLimitMeta =
    memLimitText && sourceLabel
      ? tx`Limit: ${memLimitText} · ${sourceLabel}`
      : memLimitText
        ? tx`Limit: ${memLimitText}`
        : vmMemText
          ? tx`Docker VM: ${vmMemText}`
          : null;
  const memSubParts: string[] = [];
  if (memSummary.peak !== null && points.length >= 2) {
    const peak = formatBinaryBytes(memSummary.peak);
    memSubParts.push(tx`Peak ${peak}`);
  }
  if (memLimitMeta) memSubParts.push(memLimitMeta);
  const memSubText = memSubParts.length > 0 ? memSubParts.join(" · ") : null;

  // Disk I/O series (Rate B/s or Cumulative bytes)
  const diskReadValues = useMemo(
    () => points.map((p) => (ioMode === "rate" ? p.diskReadRate : p.sample.diskReadBytes)),
    [points, ioMode],
  );
  const diskWriteValues = useMemo(
    () => points.map((p) => (ioMode === "rate" ? p.diskWriteRate : p.sample.diskWriteBytes)),
    [points, ioMode],
  );
  const diskPeak = useMemo(() => {
    const r = summarizeValues(diskReadValues).peak ?? 0;
    const w = summarizeValues(diskWriteValues).peak ?? 0;
    return Math.max(r, w);
  }, [diskReadValues, diskWriteValues]);
  const diskCeiling =
    ioMode === "rate" ? Math.max(MIN_IO_RATE_CEILING, diskPeak * 1.2) : Math.max(MIN_IO_TOTAL_CEILING, diskPeak * 1.15);
  const diskTicks = useMemo(() => niceAxisTicks(diskCeiling, 3, 1000), [diskCeiling]);
  const diskTotalStr = displaySample
    ? (displaySample.raw?.blockIo ??
      `${formatDecimalBytes(displaySample.diskReadBytes)} / ${formatDecimalBytes(displaySample.diskWriteBytes)}`)
    : null;
  const hasDiskRates =
    displayPoint !== null && (displayPoint.diskReadRate !== null || displayPoint.diskWriteRate !== null);
  const diskRateStr = hasDiskRates
    ? `R ${formatThroughputRate(displayPoint.diskReadRate)} · W ${formatThroughputRate(displayPoint.diskWriteRate)}`
    : null;
  const diskValueText = ioMode === "rate" ? (diskRateStr ?? diskTotalStr ?? "—") : (diskTotalStr ?? "—");
  const formatTotalMeta = (total: string) => tx`Total ${total}`;
  const diskSubText = ioMode === "rate" ? (diskTotalStr ? formatTotalMeta(diskTotalStr) : null) : diskRateStr;

  // Network I/O series (Rate B/s or Cumulative bytes)
  const netRxValues = useMemo(
    () => points.map((p) => (ioMode === "rate" ? p.netRxRate : p.sample.netRxBytes)),
    [points, ioMode],
  );
  const netTxValues = useMemo(
    () => points.map((p) => (ioMode === "rate" ? p.netTxRate : p.sample.netTxBytes)),
    [points, ioMode],
  );
  const netPeak = useMemo(() => {
    const rx = summarizeValues(netRxValues).peak ?? 0;
    const txVal = summarizeValues(netTxValues).peak ?? 0;
    return Math.max(rx, txVal);
  }, [netRxValues, netTxValues]);
  const netCeiling =
    ioMode === "rate" ? Math.max(MIN_IO_RATE_CEILING, netPeak * 1.2) : Math.max(MIN_IO_TOTAL_CEILING, netPeak * 1.15);
  const netTicks = useMemo(() => niceAxisTicks(netCeiling, 3, 1000), [netCeiling]);
  const netTotalStr = displaySample
    ? (displaySample.raw?.netIo ??
      `${formatDecimalBytes(displaySample.netRxBytes)} / ${formatDecimalBytes(displaySample.netTxBytes)}`)
    : null;
  const hasNetRates = displayPoint !== null && (displayPoint.netRxRate !== null || displayPoint.netTxRate !== null);
  const netRateStr = hasNetRates
    ? `↓ ${formatThroughputRate(displayPoint.netRxRate)} · ↑ ${formatThroughputRate(displayPoint.netTxRate)}`
    : null;
  const netValueText = ioMode === "rate" ? (netRateStr ?? netTotalStr ?? "—") : (netTotalStr ?? "—");
  const netSubText = ioMode === "rate" ? (netTotalStr ? formatTotalMeta(netTotalStr) : null) : netRateStr;

  const handleGridKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === " " && running) {
      e.preventDefault();
      onTogglePause();
      return;
    }
    if (!points.length) return;
    if (e.key === "Escape") {
      setKeyboardIndex(null);
      setHoverIndex(null);
      onActiveTimestampChange?.(null);
      return;
    }
    let nextKey: number | null = null;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      nextKey = Math.max(0, (keyboardIndex ?? points.length - 1) - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      nextKey = keyboardIndex === null ? points.length - 1 : Math.min(points.length - 1, keyboardIndex + 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      nextKey = 0;
    } else if (e.key === "End") {
      e.preventDefault();
      nextKey = points.length - 1;
    } else {
      return;
    }
    setKeyboardIndex(nextKey);
    notifyScrub(hoverIndex, nextKey);
  };

  const scrubbedClock = activeIndex !== null && displaySample ? formatLocalClock(displaySample.timestampMs) : null;
  const pids = displaySample
    ? displaySample.raw?.pids || (displaySample.pids > 0 ? String(displaySample.pids) : null)
    : null;

  const statusTone = !running ? styles.dotMuted : paused ? styles.dotWarn : styles.dotOk;

  const cpuTone: ChartSeriesConfig["tone"] =
    cpuLevel === "danger" ? "danger" : cpuLevel === "warn" ? "warn" : "primary";
  const memTone: ChartSeriesConfig["tone"] =
    memLevel === "danger" ? "danger" : memLevel === "warn" ? "warn" : "primary";

  return (
    <>
      <div className={clsx(styles.sectionBanner, styles.resourceBanner)}>
        <span className={styles.resourceBannerLeft}>
          <span>{bannerTitle ?? <T>Resource Usage</T>}</span>
          <span className={styles.statsStatusBadge}>
            <span className={clsx(styles.statusDot, statusTone)} aria-hidden="true" />
            <span>{!running ? <T>Last session</T> : paused ? <T>Paused</T> : <T>Live</T>}</span>
          </span>
          {statusMeta && <span className={styles.mutedMeta}>{statusMeta}</span>}
          {pids && <span className={clsx(styles.mutedMeta, styles.mono)}>{tx`PIDs ${pids}`}</span>}
          {scrubbedClock && (
            <span className={styles.statsScrubTime} aria-live="polite">
              {scrubbedClock}
            </span>
          )}
        </span>

        <span className={styles.resourceBannerControls}>
          <SegmentedControl
            className={styles.statsSegmented}
            aria-label="Time window"
            value={timeWindow}
            options={WINDOW_OPTIONS}
            onChange={handleTimeWindowChange}
          />
          <SegmentedControl
            className={styles.statsSegmented}
            aria-label="I/O chart mode"
            value={ioMode}
            options={IO_MODE_OPTIONS}
            onChange={setStatsIoMode}
          />
          {hasMemoryLimit && (
            <SegmentedControl
              className={styles.statsSegmented}
              aria-label="Memory scale"
              value={memoryScale}
              options={MEM_SCALE_OPTIONS}
              onChange={setStatsMemoryScale}
            />
          )}
          {running && (
            <IconButton
              icon={paused ? "resume" : "pause"}
              size="small"
              iconSize={14}
              title={paused ? "Resume metrics" : "Pause metrics"}
              aria-pressed={paused}
              onClick={onTogglePause}
            />
          )}
          <IconButton
            icon="reset-frame"
            size="small"
            iconSize={14}
            title="Clear metrics history"
            disabled={samples.length === 0}
            onClick={() => {
              setHoverIndex(null);
              setKeyboardIndex(null);
              onActiveTimestampChange?.(null);
              onClear();
            }}
          />
          {extraBannerActions}
        </span>
      </div>

      {running && statsLoading && samples.length === 0 ? (
        <div className={styles.emptySection}>
          <Spinner size={12} /> <T>Loading…</T>
        </div>
      ) : running && samples.length === 0 ? (
        <div className={styles.emptySection}>
          <T>Metrics unavailable</T>
        </div>
      ) : (
        <div
          className={styles.statsGridWrap}
          tabIndex={0}
          role="region"
          aria-label={txFn("Container resource metrics")}
          onKeyDown={handleGridKeyDown}
          onBlur={() => {
            setKeyboardIndex(null);
            notifyScrub(hoverIndex, null);
          }}
        >
          <div className={styles.statsGrid}>
            <MetricChartCard
              title="CPU"
              primaryValue={cpuValueText}
              primaryLevel={cpuLevel}
              subText={cpuSubText}
              points={points}
              series={[{ id: "cpu", values: cpuValues, tone: cpuTone, fill: true }]}
              ticks={cpuTicks}
              formatTick={(v) => `${Number(v.toFixed(1))}%`}
              referenceLine={cpuCapPct ? { value: cpuCapPct, label: txFn("Limit"), level: cpuLevel } : null}
              activeIndex={activeIndex}
              onHoverIndex={handleHoverIndex}
            />

            <MetricChartCard
              title="Memory"
              primaryValue={memValueText}
              primaryLevel={memLevel}
              subText={memSubText}
              points={points}
              series={[{ id: "mem", values: memValues, tone: memTone, fill: true }]}
              ticks={memTicks}
              formatTick={formatBinaryBytes}
              referenceLine={
                effectiveMemLimit > 0 ? { value: effectiveMemLimit, label: txFn("Limit"), level: memLevel } : null
              }
              activeIndex={activeIndex}
              onHoverIndex={handleHoverIndex}
            />

            <MetricChartCard
              title="Disk I/O"
              primaryValue={diskValueText}
              subText={diskSubText}
              legend={[
                { label: "Read", tone: "primary" },
                { label: "Write", tone: "secondary", dashed: true },
              ]}
              points={points}
              series={[
                { id: "disk-read", values: diskReadValues, tone: "primary", fill: true },
                { id: "disk-write", values: diskWriteValues, tone: "secondary", dashed: true },
              ]}
              ticks={diskTicks}
              formatTick={ioMode === "rate" ? formatThroughputRate : formatDecimalBytes}
              activeIndex={activeIndex}
              onHoverIndex={handleHoverIndex}
            />

            <MetricChartCard
              title="Network I/O"
              primaryValue={netValueText}
              subText={netSubText}
              legend={[
                { label: "Received", tone: "primary" },
                { label: "Sent", tone: "secondary", dashed: true },
              ]}
              points={points}
              series={[
                { id: "net-rx", values: netRxValues, tone: "primary", fill: true },
                { id: "net-tx", values: netTxValues, tone: "secondary", dashed: true },
              ]}
              ticks={netTicks}
              formatTick={ioMode === "rate" ? formatThroughputRate : formatDecimalBytes}
              activeIndex={activeIndex}
              onHoverIndex={handleHoverIndex}
            />
          </div>
        </div>
      )}
    </>
  );
}
