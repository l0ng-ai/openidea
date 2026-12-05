import { beforeEach, describe, expect, it } from "vitest";
import type { DockerContainerStats } from "@/platform/ipc";
import { deriveStatsSeries } from "./containerStats";
import {
  aggregateComposeTick,
  clearComposeStatsHistory,
  composeStatsScope,
  MAX_COMPOSE_STATS_TICKS,
  MAX_TRACKED_COMPOSE_PROJECTS,
  pushComposeStatsTick,
  resetComposeStatsStore,
  useComposeStatsStore,
} from "./composeStats";

function makeStats(overrides: Partial<DockerContainerStats> = {}): DockerContainerStats {
  return {
    cpuPerc: "10.00%",
    memUsage: "100MiB / 114.3GiB",
    memPerc: "0.09%",
    netIo: "1MB / 500kB",
    blockIo: "2MB / 4MB",
    pids: "10",
    ...overrides,
  };
}

beforeEach(() => {
  resetComposeStatsStore();
});

describe("aggregateComposeTick", () => {
  it("sums CPU, memory, I/O, and PIDs while keeping shared Docker VM limit instead of multiplying it", () => {
    const t0 = 1_700_000_000_000;
    const tick = aggregateComposeTick(
      {
        "r-1": makeStats({
          cpuPerc: "25.50%",
          memUsage: "100MiB / 114.3GiB",
          netIo: "1MB / 200kB",
          blockIo: "5MB / 10MB",
          pids: "17",
        }),
        "r-2": makeStats({
          cpuPerc: "90.50%",
          memUsage: "200MiB / 114.3GiB",
          netIo: "2MB / 300kB",
          blockIo: "3MB / 6MB",
          pids: "16",
        }),
      },
      null,
      t0,
    );

    expect(tick.aggregate.cpuPercent).toBeCloseTo(116.0, 5);
    expect(tick.aggregate.memUsedBytes).toBe(300 * 1024 ** 2);
    // Shared VM memory limit is not multiplied by 2.
    expect(tick.aggregate.memLimitBytes).toBeCloseTo(114.3 * 1024 ** 3, -5);
    expect(tick.aggregate.netRxBytes).toBe(3_000_000);
    expect(tick.aggregate.netTxBytes).toBe(500_000);
    expect(tick.aggregate.diskReadBytes).toBe(8_000_000);
    expect(tick.aggregate.diskWriteBytes).toBe(16_000_000);
    expect(tick.aggregate.pids).toBe(33);
  });

  it("sums distinct per-container cgroup memory limits", () => {
    const tick = aggregateComposeTick(
      {
        db: makeStats({ memUsage: "1GiB / 2GiB" }),
        api: makeStats({ memUsage: "512MiB / 4GiB" }),
      },
      null,
      1000,
    );
    expect(tick.aggregate.memLimitBytes).toBe(6 * 1024 ** 3);
  });

  it("computes summed I/O rates per container so a container stopping or restarting does not zero healthy containers", () => {
    const t0 = 1_700_000_000_000;
    const tick1 = aggregateComposeTick(
      {
        c1: makeStats({ blockIo: "10MB / 20MB", netIo: "5MB / 1MB" }),
        c2: makeStats({ blockIo: "50MB / 100MB", netIo: "40MB / 10MB" }),
      },
      null,
      t0,
    );
    // At t0 + 2s: c1 writes +4MB and receives +2MB; c2 restarted with counters reset near zero.
    const tick2 = aggregateComposeTick(
      {
        c1: makeStats({ blockIo: "12MB / 24MB", netIo: "7MB / 2MB" }),
        c2: makeStats({ blockIo: "0B / 0B", netIo: "0B / 0B" }),
      },
      tick1,
      t0 + 2000,
    );

    const { points } = deriveStatsSeries([tick1.aggregate, tick2.aggregate], 60_000);
    expect(points).toHaveLength(2);
    // Only c1's valid forward delta contributes: read 1 MB/s, write 2 MB/s, rx 1 MB/s, tx 500 kB/s.
    expect(points[1]!.diskReadRate).toBe(1_000_000);
    expect(points[1]!.diskWriteRate).toBe(2_000_000);
    expect(points[1]!.netRxRate).toBe(1_000_000);
    expect(points[1]!.netTxRate).toBe(500_000);
  });
});

describe("compose stats ring buffer store", () => {
  it("caps per-project ticks and LRU-evicts oldest projects", () => {
    const scope = composeStatsScope("default", "stack-0");
    for (let i = 0; i < MAX_COMPOSE_STATS_TICKS + 15; i++) {
      pushComposeStatsTick(scope, { c1: makeStats() }, 1_700_000_000_000 + i * 3000);
    }
    const ticks = useComposeStatsStore.getState().byScope[scope]!;
    expect(ticks).toHaveLength(MAX_COMPOSE_STATS_TICKS);

    for (let p = 1; p <= MAX_TRACKED_COMPOSE_PROJECTS + 1; p++) {
      pushComposeStatsTick(composeStatsScope("default", `stack-${p}`), { c1: makeStats() }, 1000);
    }
    const scopes = Object.keys(useComposeStatsStore.getState().byScope);
    expect(scopes).toHaveLength(MAX_TRACKED_COMPOSE_PROJECTS);
    expect(scopes).not.toContain(scope);

    clearComposeStatsHistory(composeStatsScope("default", `stack-${MAX_TRACKED_COMPOSE_PROJECTS + 1}`));
    expect(Object.keys(useComposeStatsStore.getState().byScope)).toHaveLength(MAX_TRACKED_COMPOSE_PROJECTS - 1);
  });
});
