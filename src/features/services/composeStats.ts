/**
 * Bounded per-Compose-project resource history store and aggregation helpers.
 *
 * Each 3s `ComposeProjectDashboard` poll pushes one `ComposeStatsTick` holding both
 * the raw per-container snapshot (so crosshair scrubbing updates the Services table
 * with exact per-service attribution) and the summed stack-level `StatsSample`
 * (computing I/O rates per container first so a single container stopping or
 * restarting does not introduce false drops into the stack rate).
 */
import { create } from "zustand";
import type { DockerContainerStats } from "@/platform/ipc";
import {
  MAX_CONTINUOUS_GAP_MS,
  sampleFromLegacyStats,
  type PrecomputedIoRates,
  type StatsSample,
} from "./containerStats";

/** 15 minutes at the default 3s poll cadence. */
export const MAX_COMPOSE_STATS_TICKS = 300;
/** Cap retained histories across Compose projects so memory stays bounded. */
export const MAX_TRACKED_COMPOSE_PROJECTS = 8;

export interface ComposeStatsTick {
  timestampMs: number;
  byId: Record<string, DockerContainerStats>;
  aggregate: StatsSample;
}

interface ComposeStatsStore {
  byScope: Record<string, ComposeStatsTick[]>;
  order: string[];
}

const INITIAL_STORE: ComposeStatsStore = {
  byScope: {},
  order: [],
};

export const useComposeStatsStore = create<ComposeStatsStore>(() => ({ ...INITIAL_STORE }));

export function composeStatsScope(conn: string, project: string): string {
  return `${conn}\0${project}`;
}

/**
 * Aggregates one tick of per-container `docker stats` snapshots into a stack-level
 * `StatsSample`, computing I/O rates per container against `prevTick` when continuous.
 */
export function aggregateComposeTick(
  byId: Record<string, DockerContainerStats>,
  prevTick: ComposeStatsTick | null,
  timestampMs: number,
): ComposeStatsTick {
  const entries = Object.entries(byId);
  const parsed = new Map<string, StatsSample>();
  let cpuPercent = 0;
  let memUsedBytes = 0;
  let netRxBytes = 0;
  let netTxBytes = 0;
  let diskReadBytes = 0;
  let diskWriteBytes = 0;
  let pids = 0;
  const limits: number[] = [];

  for (const [id, stats] of entries) {
    const sample = sampleFromLegacyStats(stats, timestampMs);
    parsed.set(id, sample);
    cpuPercent += sample.cpuPercent;
    memUsedBytes += sample.memUsedBytes;
    netRxBytes += sample.netRxBytes;
    netTxBytes += sample.netTxBytes;
    diskReadBytes += sample.diskReadBytes;
    diskWriteBytes += sample.diskWriteBytes;
    pids += sample.pids;
    if (sample.memLimitBytes > 0) limits.push(sample.memLimitBytes);
  }

  let memLimitBytes = 0;
  if (limits.length === 1) {
    memLimitBytes = limits[0]!;
  } else if (limits.length > 1) {
    const firstLimit = limits[0]!;
    const allEqual = limits.every((l) => l === firstLimit);
    // All replicas reporting the exact same limit usually reflects the shared Docker VM RAM;
    // only sum when containers carry distinct cgroup caps or combined usage exceeds one limit.
    memLimitBytes = allEqual && memUsedBytes <= firstLimit ? firstLimit : limits.reduce((acc, l) => acc + l, 0);
  }
  const memPercent = memLimitBytes > 0 ? Math.min(100, (memUsedBytes / memLimitBytes) * 100) : 0;

  let rates: PrecomputedIoRates = { diskRead: null, diskWrite: null, netRx: null, netTx: null };
  const dtMs = prevTick ? timestampMs - prevTick.timestampMs : 0;
  if (prevTick && dtMs > 0 && dtMs <= MAX_CONTINUOUS_GAP_MS) {
    let diskReadSum = 0;
    let diskReadCount = 0;
    let diskWriteSum = 0;
    let diskWriteCount = 0;
    let netRxSum = 0;
    let netRxCount = 0;
    let netTxSum = 0;
    let netTxCount = 0;

    for (const [id, curr] of parsed) {
      const prevRaw = prevTick.byId[id];
      if (!prevRaw) continue;
      const prev = sampleFromLegacyStats(prevRaw, prevTick.timestampMs);
      if (curr.diskReadBytes >= prev.diskReadBytes) {
        diskReadSum += ((curr.diskReadBytes - prev.diskReadBytes) * 1000) / dtMs;
        diskReadCount += 1;
      }
      if (curr.diskWriteBytes >= prev.diskWriteBytes) {
        diskWriteSum += ((curr.diskWriteBytes - prev.diskWriteBytes) * 1000) / dtMs;
        diskWriteCount += 1;
      }
      if (curr.netRxBytes >= prev.netRxBytes) {
        netRxSum += ((curr.netRxBytes - prev.netRxBytes) * 1000) / dtMs;
        netRxCount += 1;
      }
      if (curr.netTxBytes >= prev.netTxBytes) {
        netTxSum += ((curr.netTxBytes - prev.netTxBytes) * 1000) / dtMs;
        netTxCount += 1;
      }
    }

    rates = {
      diskRead: diskReadCount > 0 ? diskReadSum : null,
      diskWrite: diskWriteCount > 0 ? diskWriteSum : null,
      netRx: netRxCount > 0 ? netRxSum : null,
      netTx: netTxCount > 0 ? netTxSum : null,
    };
  }

  return {
    timestampMs,
    byId: { ...byId },
    aggregate: {
      timestampMs,
      cpuPercent,
      onlineCpus: null,
      memUsedBytes,
      memLimitBytes,
      memPercent,
      netRxBytes,
      netTxBytes,
      diskReadBytes,
      diskWriteBytes,
      pids,
      approximateIo: true,
      rates,
    },
  };
}

export function pushComposeStatsTick(
  scope: string,
  byId: Record<string, DockerContainerStats>,
  timestampMs = Date.now(),
): void {
  if (Object.keys(byId).length === 0) return;
  useComposeStatsStore.setState((state) => {
    const existing = state.byScope[scope] ?? [];
    const prev = existing.at(-1) ?? null;
    const effectiveTs = prev && timestampMs <= prev.timestampMs ? prev.timestampMs + 1 : timestampMs;
    const tick = aggregateComposeTick(byId, prev, effectiveTs);
    const nextTicks =
      existing.length >= MAX_COMPOSE_STATS_TICKS
        ? [...existing.slice(existing.length - MAX_COMPOSE_STATS_TICKS + 1), tick]
        : [...existing, tick];
    const nextOrder = [...state.order.filter((k) => k !== scope), scope];
    const nextByScope: Record<string, ComposeStatsTick[]> = { ...state.byScope, [scope]: nextTicks };
    while (nextOrder.length > MAX_TRACKED_COMPOSE_PROJECTS) {
      const evicted = nextOrder.shift();
      if (evicted && evicted !== scope) {
        delete nextByScope[evicted];
      }
    }
    return { byScope: nextByScope, order: nextOrder };
  });
}

export function clearComposeStatsHistory(scope: string): void {
  useComposeStatsStore.setState((state) => {
    if (!(scope in state.byScope)) return state;
    const nextByScope = { ...state.byScope };
    delete nextByScope[scope];
    return {
      byScope: nextByScope,
      order: state.order.filter((k) => k !== scope),
    };
  });
}

/** Resets Compose stats history (intended for tests). */
export function resetComposeStatsStore(): void {
  useComposeStatsStore.setState({ ...INITIAL_STORE });
}
