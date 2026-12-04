/**
 * Live container resource history store, Engine API streaming hook (with graceful
 * polling fallback), throughput rate derivation, nice axis ticks, and segmented
 * SVG geometry for Services › Docker › Dashboard.
 */
import { useEffect, useState } from "react";
import { create } from "zustand";
import { Channel } from "@tauri-apps/api/core";
import {
  call,
  commands,
  isCancelled,
  isTauri,
  nextRequestId,
  type DockerContainerStats,
  type DockerContainerStatsSample,
} from "@/platform/ipc";
import { useToolWindowShown } from "@/workbench/contributions";
import { endpointOf } from "./store";

export type StatsTimeWindow = "1m" | "5m" | "15m";
export type IoChartMode = "rate" | "total";
export type MemoryScaleMode = "auto" | "limit";
export type PressureLevel = "normal" | "warn" | "danger";

export const TIME_WINDOW_MS: Record<StatsTimeWindow, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
};

/** 15 minutes at 1 Hz per container. */
export const MAX_CONTAINER_STATS_SAMPLES = 900;
/** Cap retained histories across containers so memory stays bounded. */
export const MAX_TRACKED_CONTAINERS = 8;
/** Break plotted lines across downtime / pause gaps longer than 15 seconds. */
export const MAX_CONTINUOUS_GAP_MS = 15_000;
/** Default polling fallback delay (`top` interval) when streaming is unavailable. */
export const STATS_FALLBACK_POLL_MS = 3000;

export interface PrecomputedIoRates {
  diskRead: number | null;
  diskWrite: number | null;
  netRx: number | null;
  netTx: number | null;
}

export interface StatsSample {
  timestampMs: number;
  cpuPercent: number;
  onlineCpus: number | null;
  memUsedBytes: number;
  memLimitBytes: number;
  memPercent: number;
  netRxBytes: number;
  netTxBytes: number;
  diskReadBytes: number;
  diskWriteBytes: number;
  pids: number;
  approximateIo: boolean;
  /** Original CLI strings when sampled via legacy one-shot `docker stats` fallback. */
  raw?: DockerContainerStats;
  /** Optional pre-aggregated I/O rates (used by Compose stacks to sum per-container rates cleanly). */
  rates?: PrecomputedIoRates;
}

export interface DerivedStatsPoint {
  sample: StatsSample;
  diskReadRate: number | null;
  diskWriteRate: number | null;
  netRxRate: number | null;
  netTxRate: number | null;
  /** True when a downtime or pause gap precedes this sample (splits SVG path). */
  gapBefore: boolean;
}

interface ContainerStatsStore {
  /** Ring buffer per `${conn}\0${containerId}`. */
  byScope: Record<string, StatsSample[]>;
  /** LRU order of tracked scopes (oldest first, newest last). */
  order: string[];
  timeWindow: StatsTimeWindow;
  ioMode: IoChartMode;
  memoryScale: MemoryScaleMode;
}

const INITIAL_STORE: ContainerStatsStore = {
  byScope: {},
  order: [],
  timeWindow: "5m",
  ioMode: "rate",
  memoryScale: "auto",
};

export const useContainerStatsStore = create<ContainerStatsStore>(() => ({ ...INITIAL_STORE }));

export function containerStatsScope(conn: string, containerId: string): string {
  return `${conn}\0${containerId}`;
}

export function pushContainerStatsSample(scope: string, sample: StatsSample): void {
  useContainerStatsStore.setState((state) => {
    const existing = state.byScope[scope] ?? [];
    const last = existing.at(-1);
    if (last && sample.timestampMs <= last.timestampMs) {
      return state;
    }
    const nextSamples =
      existing.length >= MAX_CONTAINER_STATS_SAMPLES
        ? [...existing.slice(existing.length - MAX_CONTAINER_STATS_SAMPLES + 1), sample]
        : [...existing, sample];
    const nextOrder = [...state.order.filter((k) => k !== scope), scope];
    const nextByScope: Record<string, StatsSample[]> = { ...state.byScope, [scope]: nextSamples };
    while (nextOrder.length > MAX_TRACKED_CONTAINERS) {
      const evicted = nextOrder.shift();
      if (evicted && evicted !== scope) {
        delete nextByScope[evicted];
      }
    }
    return { byScope: nextByScope, order: nextOrder };
  });
}

export function clearContainerStatsHistory(scope: string): void {
  useContainerStatsStore.setState((state) => {
    if (!(scope in state.byScope)) return state;
    const nextByScope = { ...state.byScope };
    delete nextByScope[scope];
    return {
      byScope: nextByScope,
      order: state.order.filter((k) => k !== scope),
    };
  });
}

export function setStatsTimeWindow(timeWindow: StatsTimeWindow): void {
  useContainerStatsStore.setState({ timeWindow });
}

export function setStatsIoMode(ioMode: IoChartMode): void {
  useContainerStatsStore.setState({ ioMode });
}

export function setStatsMemoryScale(memoryScale: MemoryScaleMode): void {
  useContainerStatsStore.setState({ memoryScale });
}

/** Resets in-memory history and preferences (intended for tests). */
export function resetContainerStatsStore(): void {
  useContainerStatsStore.setState({ ...INITIAL_STORE });
}

// ---------------------------------------------------------------------------
// Parsing & formatting helpers

const UNIT_MULTIPLIERS: Record<string, number> = {
  B: 1,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
  PiB: 1024 ** 5,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
  kB: 1000,
  KB: 1000,
  MB: 1000 ** 2,
  GB: 1000 ** 3,
  TB: 1000 ** 4,
  PB: 1000 ** 5,
  K: 1000,
  k: 1000,
  M: 1000 ** 2,
  G: 1000 ** 3,
  T: 1000 ** 4,
};

function parseUnitBytes(raw: string | undefined | null): number {
  if (!raw) return 0;
  const s = raw.trim();
  if (!s) return 0;
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)?$/.exec(s);
  if (!m) return 0;
  const num = Number.parseFloat(m[1]!);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const unit = m[2] ?? "";
  if (!unit) return num;
  const mult = UNIT_MULTIPLIERS[unit] ?? UNIT_MULTIPLIERS[unit.replace(/B$/i, "")];
  return mult ? num * mult : num;
}

function parsePair(raw: string | undefined | null): [number, number] {
  const parts = (raw ?? "").split("/");
  return [parseUnitBytes(parts[0]), parseUnitBytes(parts[1])];
}

function parsePct(raw: string | undefined | null): number {
  if (!raw) return 0;
  const n = Number.parseFloat(raw.replace(/%/g, "").trim());
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** Converts a one-shot `DockerContainerStats` CLI snapshot into a structured `StatsSample`. */
export function sampleFromLegacyStats(stats: DockerContainerStats, timestampMs = Date.now()): StatsSample {
  const [memUsedBytes, memLimitBytes] = parsePair(stats.memUsage);
  const [netRxBytes, netTxBytes] = parsePair(stats.netIo);
  const [diskReadBytes, diskWriteBytes] = parsePair(stats.blockIo);
  const parsedMemPct = parsePct(stats.memPerc);
  const memPercent =
    parsedMemPct > 0 || memLimitBytes <= 0 ? parsedMemPct : Math.min(100, (memUsedBytes / memLimitBytes) * 100);
  const pids = Number.parseInt((stats.pids ?? "").trim(), 10);
  return {
    timestampMs,
    cpuPercent: parsePct(stats.cpuPerc),
    onlineCpus: null,
    memUsedBytes,
    memLimitBytes,
    memPercent,
    netRxBytes,
    netTxBytes,
    diskReadBytes,
    diskWriteBytes,
    pids: Number.isFinite(pids) && pids >= 0 ? pids : 0,
    approximateIo: true,
    raw: stats,
  };
}

/** Converts an Engine API `DockerContainerStatsSample` IPC payload into a `StatsSample`. */
export function sampleFromStreamPayload(payload: DockerContainerStatsSample): StatsSample {
  return {
    timestampMs: payload.timestampMs,
    cpuPercent: payload.cpuPercent ?? 0,
    onlineCpus: payload.onlineCpus ?? null,
    memUsedBytes: payload.memUsedBytes,
    memLimitBytes: payload.memLimitBytes,
    memPercent: payload.memPercent ?? 0,
    netRxBytes: payload.netRxBytes,
    netTxBytes: payload.netTxBytes,
    diskReadBytes: payload.diskReadBytes,
    diskWriteBytes: payload.diskWriteBytes,
    pids: payload.pids,
    approximateIo: payload.approximateIo,
  };
}

/** Formats binary bytes (`0 B`, `512 KiB`, `891.8 MiB`, `1.16 GiB`). */
export function formatBinaryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  if (idx === 0) return `${Math.round(val)} B`;
  const digits = val >= 100 ? 1 : val >= 10 ? 1 : 2;
  const formatted = digits > 0 ? val.toFixed(digits).replace(/\.?0+$/, "") : val.toFixed(0);
  return `${formatted} ${units[idx]!}`;
}

/** Formats decimal bytes (`0 B`, `450 kB`, `281 MB`, `11.4 GB`). */
export function formatDecimalBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1000 && idx < units.length - 1) {
    val /= 1000;
    idx++;
  }
  if (idx === 0) return `${Math.round(val)} B`;
  const digits = val >= 100 ? 0 : val >= 10 ? 1 : 2;
  const formatted = digits > 0 ? val.toFixed(digits).replace(/\.?0+$/, "") : val.toFixed(0);
  return `${formatted} ${units[idx]!}`;
}

/** Formats decimal byte throughput (`0 B/s`, `48 kB/s`, `12.4 MB/s`). */
export function formatThroughputRate(bytesPerSec: number | null): string {
  if (bytesPerSec === null || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) return "—";
  if (bytesPerSec < 1) return "0 B/s";
  return `${formatDecimalBytes(bytesPerSec)}/s`;
}

/** Formats CPU or memory percentage consistently (`0.0%`, `12.4%`, `142%`). */
export function formatPercentCompact(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return "0.0%";
  if (percent >= 100) return `${percent.toFixed(0)}%`;
  if (percent >= 10) return `${percent.toFixed(1)}%`;
  return `${percent.toFixed(2)}%`;
}

const localTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

/** Formats a Unix ms timestamp in the user's system local timezone (`HH:mm:ss`). */
export function formatLocalClock(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  return localTimeFormatter.format(new Date(timestampMs));
}

// ---------------------------------------------------------------------------
// Series derivation, ticks, pressure & SVG geometry

/**
 * Slices `samples` to the selected window (anchored to the latest recorded sample
 * so paused or stopped sessions remain visible) and computes per-sample I/O rates
 * and line-break gaps.
 */
export function deriveStatsSeries(
  samples: readonly StatsSample[],
  windowMs: number,
): { points: DerivedStatsPoint[]; windowStartMs: number; windowEndMs: number } {
  if (!samples.length) {
    return { points: [], windowStartMs: 0, windowEndMs: 0 };
  }
  const windowEndMs = samples[samples.length - 1]!.timestampMs;
  const windowStartMs = windowEndMs - windowMs;
  // Include one preceding sample before `windowStartMs` when available so the first
  // visible point still has an accurate rate delta.
  let firstVisible = samples.findIndex((s) => s.timestampMs >= windowStartMs);
  if (firstVisible < 0) firstVisible = samples.length - 1;
  const startIdx = Math.max(0, firstVisible - 1);

  const points: DerivedStatsPoint[] = [];
  for (let i = startIdx; i < samples.length; i++) {
    const curr = samples[i]!;
    const prev = i > 0 ? samples[i - 1]! : null;
    const dtMs = prev ? curr.timestampMs - prev.timestampMs : 0;
    const gapBefore = prev !== null && (dtMs <= 0 || dtMs > MAX_CONTINUOUS_GAP_MS);
    const rate = (a: number, b: number): number | null => {
      if (!prev || gapBefore || dtMs <= 0 || b < a) return null;
      return ((b - a) * 1000) / dtMs;
    };
    if (i >= firstVisible) {
      const pre = !gapBefore ? curr.rates : undefined;
      points.push({
        sample: curr,
        diskReadRate: pre ? pre.diskRead : rate(prev?.diskReadBytes ?? 0, curr.diskReadBytes),
        diskWriteRate: pre ? pre.diskWrite : rate(prev?.diskWriteBytes ?? 0, curr.diskWriteBytes),
        netRxRate: pre ? pre.netRx : rate(prev?.netRxBytes ?? 0, curr.netRxBytes),
        netTxRate: pre ? pre.netTx : rate(prev?.netTxBytes ?? 0, curr.netTxBytes),
        gapBefore: i > firstVisible && gapBefore,
      });
    }
  }
  return { points, windowStartMs, windowEndMs };
}

export interface SeriesSummary {
  current: number | null;
  peak: number | null;
  avg: number | null;
}

export function summarizeValues(values: ReadonlyArray<number | null>): SeriesSummary {
  let sum = 0;
  let count = 0;
  let peak = -Infinity;
  let current: number | null = null;
  for (const v of values) {
    if (v !== null && Number.isFinite(v) && v >= 0) {
      current = v;
      sum += v;
      count += 1;
      if (v > peak) peak = v;
    }
  }
  if (count === 0) return { current: null, peak: null, avg: null };
  return { current, peak, avg: sum / count };
}

/** Pressure tone for CPU / Memory ratios (`0..100+`). */
export function pressureForRatio(percent: number): PressureLevel {
  if (!Number.isFinite(percent)) return "normal";
  if (percent >= 95) return "danger";
  if (percent >= 85) return "warn";
  return "normal";
}

const DECIMAL_STEPS = [1, 2, 2.5, 5, 10];
const BINARY_STEPS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024];

/**
 * Generates clean Y-axis ticks from `0` up to `>= maxVal` using either decimal (`10`),
 * SI byte (`1000`), or IEC binary byte (`1024`) human-readable step intervals.
 */
export function niceAxisTicks(maxVal: number, targetIntervals = 3, base: 10 | 1000 | 1024 = 10): number[] {
  const safeMax = Number.isFinite(maxVal) && maxVal > 0 ? maxVal : 1;
  const intervals = Math.max(1, targetIntervals);

  if (base === 1024) {
    let unitScale = 1;
    while (safeMax / unitScale >= 1024 && unitScale < 1024 ** 5) {
      unitScale *= 1024;
    }
    const rawStep = safeMax / unitScale / intervals;
    let chosen = BINARY_STEPS[BINARY_STEPS.length - 1]!;
    for (const s of BINARY_STEPS) {
      if (s >= rawStep) {
        chosen = s;
        break;
      }
    }
    const step = chosen * unitScale;
    const count = Math.max(1, Math.ceil(safeMax / step));
    return Array.from({ length: count + 1 }, (_, i) => i * step);
  }

  const rawStep = safeMax / intervals;
  const power = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / power;
  const factor = DECIMAL_STEPS.find((s) => s >= norm) ?? 10;
  const step = factor * power;
  const count = Math.max(1, Math.ceil(safeMax / step));
  return Array.from({ length: count + 1 }, (_, i) => Number((i * step).toPrecision(12)));
}

export interface SegmentedSeriesPaths {
  line: string;
  area: string;
  /** Isolated single-point coordinates that cannot form a 2-point line segment. */
  isolated: Array<{ x: number; y: number }>;
}

/**
 * Builds SVG line & area path strings for a series, cleanly breaking across `null`
 * values and `gapBefore` downtime boundaries so restarts never bridge fake lines.
 */
export function buildSegmentedPaths(
  points: ReadonlyArray<{ x: number; y: number | null; gapBefore: boolean }>,
  baselineY: number,
): SegmentedSeriesPaths {
  const fmt = (n: number) => Number(n.toFixed(1));
  const lineParts: string[] = [];
  const areaParts: string[] = [];
  const isolated: Array<{ x: number; y: number }> = [];

  let segment: Array<{ x: number; y: number }> = [];
  const flush = () => {
    if (segment.length === 1) {
      isolated.push(segment[0]!);
    } else if (segment.length >= 2) {
      const segLine = segment.map((p, idx) => `${idx === 0 ? "M" : "L"}${fmt(p.x)},${fmt(p.y)}`).join(" ");
      const first = segment[0]!;
      const last = segment[segment.length - 1]!;
      lineParts.push(segLine);
      areaParts.push(`${segLine} L${fmt(last.x)},${fmt(baselineY)} L${fmt(first.x)},${fmt(baselineY)} Z`);
    }
    segment = [];
  };

  for (const pt of points) {
    if (pt.gapBefore) flush();
    if (pt.y === null || !Number.isFinite(pt.y)) {
      flush();
    } else {
      segment.push({ x: pt.x, y: pt.y });
    }
  }
  flush();

  return {
    line: lineParts.join(" "),
    area: areaParts.join(" "),
    isolated,
  };
}

// ---------------------------------------------------------------------------
// Live stats subscription hook (streaming primary, 3s polling fallback)

const EMPTY_SAMPLES: readonly StatsSample[] = [];

export interface ContainerStatsStreamResult {
  samples: readonly StatsSample[];
  loading: boolean;
}

/**
 * Streams live stats for a running container into the bounded ring buffer while
 * the Services tool window and document are visible and unpaused. Automatically
 * falls back to 3s `dockerContainerStats` polling when streaming is unavailable.
 */
export function useLiveContainerStatsHistory(
  conn: string,
  containerId: string,
  running: boolean,
  paused: boolean,
): ContainerStatsStreamResult {
  const shown = useToolWindowShown();
  const scope = containerStatsScope(conn, containerId);
  const samples = useContainerStatsStore((s) => s.byScope[scope] ?? EMPTY_SAMPLES);
  const [settledScope, setSettledScope] = useState("");

  const active = running && !paused && shown && isTauri();

  useEffect(() => {
    if (!active || !containerId) return;
    let alive = true;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let inFlightPoll = false;
    let activeStreamRequest: ReturnType<typeof nextRequestId> | null = null;
    let mode: "idle" | "stream" | "poll" = "idle";

    const clearPollTimer = () => {
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
    };

    const stopStream = () => {
      if (activeStreamRequest !== null) {
        const req = activeStreamRequest;
        activeStreamRequest = null;
        void Promise.resolve(commands.cancelRequest(req)).catch(() => {});
      }
    };

    const isDocumentHidden = () => document.visibilityState === "hidden";

    const pollOnce = async () => {
      clearPollTimer();
      if (!alive || inFlightPoll || isDocumentHidden()) return;
      inFlightPoll = true;
      try {
        const stats = await call(commands.dockerContainerStats(endpointOf(conn), containerId));
        if (alive) {
          pushContainerStatsSample(scope, sampleFromLegacyStats(stats, Date.now()));
          setSettledScope(scope);
        }
      } catch {
        if (alive) setSettledScope(scope);
      } finally {
        inFlightPoll = false;
        if (alive && mode === "poll" && !isDocumentHidden()) {
          pollTimer = setTimeout(() => void pollOnce(), STATS_FALLBACK_POLL_MS);
        }
      }
    };

    const startPolling = () => {
      if (!alive || mode === "poll") return;
      stopStream();
      mode = "poll";
      if (!isDocumentHidden()) void pollOnce();
    };

    const startStream = () => {
      if (!alive || isDocumentHidden()) return;
      if (typeof commands.dockerContainerStatsStream !== "function") {
        startPolling();
        return;
      }
      clearPollTimer();
      stopStream();
      mode = "stream";
      let receivedAny = false;
      try {
        const request = nextRequestId();
        const channel = new Channel<DockerContainerStatsSample>();
        channel.onmessage = (payload) => {
          if (!alive || mode !== "stream") return;
          receivedAny = true;
          pushContainerStatsSample(scope, sampleFromStreamPayload(payload));
          setSettledScope(scope);
        };
        activeStreamRequest = request;
        call(commands.dockerContainerStatsStream(request, endpointOf(conn), containerId, channel))
          .then(() => {
            if (!alive || activeStreamRequest !== request) return;
            activeStreamRequest = null;
            setSettledScope(scope);
            if (!receivedAny) startPolling();
          })
          .catch((e) => {
            if (!alive || activeStreamRequest !== request) return;
            activeStreamRequest = null;
            if (isCancelled(e)) return;
            if (!receivedAny) {
              startPolling();
            } else {
              setSettledScope(scope);
            }
          });
      } catch {
        startPolling();
      }
    };

    const onVisibility = () => {
      if (isDocumentHidden()) {
        clearPollTimer();
        stopStream();
        mode = "idle";
      } else {
        startStream();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    if (!isDocumentHidden()) startStream();

    return () => {
      alive = false;
      clearPollTimer();
      stopStream();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, conn, containerId, scope]);

  return {
    samples,
    loading: active && samples.length === 0 && settledScope !== scope,
  };
}
