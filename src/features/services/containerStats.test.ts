import { beforeEach, describe, expect, it } from "vitest";
import {
  buildSegmentedPaths,
  clearContainerStatsHistory,
  containerStatsScope,
  deriveStatsSeries,
  formatBinaryBytes,
  formatDecimalBytes,
  formatThroughputRate,
  MAX_CONTAINER_STATS_SAMPLES,
  MAX_TRACKED_CONTAINERS,
  niceAxisTicks,
  pushContainerStatsSample,
  resetContainerStatsStore,
  sampleFromLegacyStats,
  useContainerStatsStore,
  type StatsSample,
} from "./containerStats";

function makeSample(overrides: Partial<StatsSample> = {}): StatsSample {
  return {
    timestampMs: 1_700_000_000_000,
    cpuPercent: 12.5,
    onlineCpus: 4,
    memUsedBytes: 512 * 1024 * 1024,
    memLimitBytes: 4 * 1024 ** 3,
    memPercent: 12.5,
    netRxBytes: 1_000_000,
    netTxBytes: 500_000,
    diskReadBytes: 2_000_000,
    diskWriteBytes: 4_000_000,
    pids: 12,
    approximateIo: false,
    ...overrides,
  };
}

beforeEach(() => {
  resetContainerStatsStore();
});

describe("container stats ring buffer store", () => {
  it("caps per-container history, rejects out-of-order timestamps, and LRU-evicts old containers", () => {
    const scope = containerStatsScope("default", "c1");
    for (let i = 0; i < MAX_CONTAINER_STATS_SAMPLES + 25; i++) {
      pushContainerStatsSample(scope, makeSample({ timestampMs: 1_700_000_000_000 + i * 1000 }));
    }
    const retained = useContainerStatsStore.getState().byScope[scope]!;
    expect(retained).toHaveLength(MAX_CONTAINER_STATS_SAMPLES);
    expect(retained[0]!.timestampMs).toBe(1_700_000_000_000 + 25_000);

    // Duplicate / older timestamps are ignored.
    pushContainerStatsSample(scope, makeSample({ timestampMs: retained.at(-1)!.timestampMs }));
    pushContainerStatsSample(scope, makeSample({ timestampMs: retained.at(-1)!.timestampMs - 500 }));
    expect(useContainerStatsStore.getState().byScope[scope]).toHaveLength(MAX_CONTAINER_STATS_SAMPLES);

    // Exceeding MAX_TRACKED_CONTAINERS evicts the least recently updated scope.
    for (let c = 2; c <= MAX_TRACKED_CONTAINERS + 2; c++) {
      pushContainerStatsSample(containerStatsScope("default", `c${c}`), makeSample({ timestampMs: 1000 }));
    }
    const keys = Object.keys(useContainerStatsStore.getState().byScope);
    expect(keys).toHaveLength(MAX_TRACKED_CONTAINERS);
    expect(keys).not.toContain(scope);

    clearContainerStatsHistory(containerStatsScope("default", `c${MAX_TRACKED_CONTAINERS + 2}`));
    expect(Object.keys(useContainerStatsStore.getState().byScope)).toHaveLength(MAX_TRACKED_CONTAINERS - 1);
  });
});

describe("deriveStatsSeries", () => {
  it("derives throughput rates, breaks across downtime gaps, and nulls counter resets", () => {
    const t0 = 1_700_000_000_000;
    const samples: StatsSample[] = [
      makeSample({ timestampMs: t0, diskReadBytes: 1000, diskWriteBytes: 2000, netRxBytes: 500, netTxBytes: 100 }),
      makeSample({
        timestampMs: t0 + 2000,
        diskReadBytes: 5000,
        diskWriteBytes: 12000,
        netRxBytes: 2500,
        netTxBytes: 500,
      }),
      // 30s downtime gap (> 15s) and counter reset after container restart.
      makeSample({
        timestampMs: t0 + 32_000,
        diskReadBytes: 200,
        diskWriteBytes: 400,
        netRxBytes: 100,
        netTxBytes: 50,
      }),
      makeSample({
        timestampMs: t0 + 33_000,
        diskReadBytes: 1200,
        diskWriteBytes: 2400,
        netRxBytes: 600,
        netTxBytes: 150,
      }),
    ];

    const { points } = deriveStatsSeries(samples, 60_000);
    expect(points).toHaveLength(4);
    expect(points[0]!.diskReadRate).toBeNull();
    expect(points[0]!.gapBefore).toBe(false);

    expect(points[1]!.diskReadRate).toBe(2000);
    expect(points[1]!.diskWriteRate).toBe(5000);
    expect(points[1]!.netRxRate).toBe(1000);
    expect(points[1]!.netTxRate).toBe(200);
    expect(points[1]!.gapBefore).toBe(false);

    // Downtime gap breaks the line and nulls rates.
    expect(points[2]!.gapBefore).toBe(true);
    expect(points[2]!.diskReadRate).toBeNull();
    expect(points[2]!.netRxRate).toBeNull();

    // Post-restart rate resumes cleanly from the new baseline.
    expect(points[3]!.gapBefore).toBe(false);
    expect(points[3]!.diskReadRate).toBe(1000);
    expect(points[3]!.diskWriteRate).toBe(2000);
    expect(points[3]!.netRxRate).toBe(500);
    expect(points[3]!.netTxRate).toBe(100);
  });

  it("anchors window to latest sample and computes rate for first visible point using preceding sample", () => {
    const t0 = 1_700_000_000_000;
    const samples: StatsSample[] = [
      makeSample({ timestampMs: t0, netRxBytes: 0 }),
      makeSample({ timestampMs: t0 + 59_000, netRxBytes: 59_000 }),
      makeSample({ timestampMs: t0 + 60_000, netRxBytes: 61_000 }),
      makeSample({ timestampMs: t0 + 120_000, netRxBytes: 121_000 }),
    ];
    const { points } = deriveStatsSeries(samples, 60_000);
    expect(points.map((p) => p.sample.timestampMs)).toEqual([t0 + 60_000, t0 + 120_000]);
    // Preceding sample at t0+59s (1s earlier) yields 2000 B/s for the first visible point at t0+60s.
    expect(points[0]!.netRxRate).toBe(2000);
  });

  it("converts legacy CLI stats strings into structured samples", () => {
    const s = sampleFromLegacyStats(
      {
        cpuPerc: "40.00%",
        memUsage: "1.5GiB / 4GiB",
        memPerc: "37.50%",
        netIo: "281MB / 1.2MB",
        blockIo: "274MB / 11.4GB",
        pids: "17",
      },
      1234,
    );
    expect(s.cpuPercent).toBe(40);
    expect(s.memUsedBytes).toBe(1.5 * 1024 ** 3);
    expect(s.memLimitBytes).toBe(4 * 1024 ** 3);
    expect(s.netRxBytes).toBe(281_000_000);
    expect(s.diskWriteBytes).toBe(11_400_000_000);
    expect(s.pids).toBe(17);
    expect(s.approximateIo).toBe(true);
  });
});

describe("axis ticks, formatting and segmented SVG paths", () => {
  it("produces clean human-readable decimal and IEC binary ticks", () => {
    expect(niceAxisTicks(20, 3, 10)).toEqual([0, 10, 20]);
    expect(niceAxisTicks(95, 3, 10)).toEqual([0, 50, 100]);
    // 1.1 GiB -> binary steps in GiB or MiB without awkward fractional GiB ticks.
    const memTicks = niceAxisTicks(900 * 1024 ** 2, 3, 1024);
    expect(memTicks[0]).toBe(0);
    expect(memTicks.at(-1)!).toBeGreaterThanOrEqual(900 * 1024 ** 2);
    expect(memTicks[1]! % 1024 ** 2).toBe(0);
  });

  it("formats binary bytes, decimal bytes, and throughput rates", () => {
    expect(formatBinaryBytes(0)).toBe("0 B");
    expect(formatBinaryBytes(512 * 1024 ** 2)).toBe("512 MiB");
    expect(formatBinaryBytes(891.8 * 1024 ** 2)).toBe("891.8 MiB");
    expect(formatDecimalBytes(100_000)).toBe("100 kB");
    expect(formatDecimalBytes(200_000_000)).toBe("200 MB");
    expect(formatDecimalBytes(11_400_000_000)).toBe("11.4 GB");
    expect(formatThroughputRate(null)).toBe("—");
    expect(formatThroughputRate(0)).toBe("0 B/s");
    expect(formatThroughputRate(100_000)).toBe("100 kB/s");
    expect(formatThroughputRate(12_400_000)).toBe("12.4 MB/s");
  });

  it("splits SVG paths across null values and downtime gaps and tracks isolated points", () => {
    const res = buildSegmentedPaths(
      [
        { x: 0, y: 10, gapBefore: false },
        { x: 10, y: 20, gapBefore: false },
        { x: 30, y: 15, gapBefore: true },
        { x: 40, y: null, gapBefore: false },
        { x: 50, y: 5, gapBefore: false },
        { x: 60, y: 8, gapBefore: false },
      ],
      80,
    );
    expect(res.line).toBe("M0,10 L10,20 M50,5 L60,8");
    expect(res.area).toBe("M0,10 L10,20 L10,80 L0,80 Z M50,5 L60,8 L60,80 L50,80 Z");
    expect(res.isolated).toEqual([{ x: 30, y: 15 }]);
  });
});
