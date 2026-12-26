import { describe, expect, it } from "vitest";
import {
  balanceTableColumns,
  clearBalancedTableColumns,
  computeBalancedColumnPercents,
  syncBalancedTableColumns,
} from "./tableAutoBalance";

describe("computeBalancedColumnPercents", () => {
  it("returns null for single-column tables and compact tables that fit without wrapping", () => {
    expect(computeBalancedColumnPercents([["Only"], ["Row"]], 800, 14)).toBeNull();
    expect(
      computeBalancedColumnPercents(
        [
          ["Metric", "Value"],
          ["Latency", "12.4 ms"],
        ],
        800,
        14,
      ),
    ).toBeNull();
  });

  it("balances comparison tables skewed by a single long outlier cell", () => {
    const pcts = computeBalancedColumnPercents(
      [
        ["Dimension", "Option A: Dedicated Engine", "Option B: Native Cloud Tables"],
        ["Query Latency", "10–30 ms dedicated (100% hot in worker RAM)", "~100–300 ms (and < 10 ms behind API cache)"],
        [
          "Mergeable Sketches",
          "Native AGGREGATE KEY (HLL_UNION, PERCENTILE_UNION)",
          "Native hll_merge + merge_tdigest",
        ],
        [
          "Co-location & Ops",
          "Runs 1 FE + 1 BE + 200 GiB PVC in cluster (isolated DB)",
          "Zero DB ops; co-located with ClusterState, EventTelemetry.PartitionUsageByDirectory (tombstones!), and MetricsStore.AccountSummaryV3",
        ],
      ],
      880,
      14,
    );
    expect(pcts).not.toBeNull();
    expect(pcts!).toHaveLength(3);
    expect(pcts!.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 2);
    // Option A and Option B stay within ~10 percentage points instead of a 25% vs 60% skew.
    expect(pcts![1]!).toBeGreaterThan(33);
    expect(pcts![2]!).toBeLessThan(47);
    expect(Math.abs(pcts![2]! - pcts![1]!)).toBeLessThan(12);
  });

  it("keeps compact metadata columns capped near their single-line width", () => {
    const pcts = computeBalancedColumnPercents(
      [
        ["Column", "Type", "Used For"],
        ["time, ArrivalHour", "datetime", "Event timestamp & hourly y=.../h=... archive folder partition"],
        [
          "Tenant, Namespace, Workspace",
          "string",
          "Archive partition keys (lowercase in EventLog; uppercase in MetricSummary)",
        ],
        [
          "operationName, statusCode, statusText",
          "string",
          "FetchItem / ListItems / GetItemMetadata; 206 (range) vs 200 (full-body)",
        ],
      ],
      880,
      14,
    );
    expect(pcts).not.toBeNull();
    expect(pcts![1]!).toBeLessThanOrEqual(14);
    expect(pcts![2]!).toBeGreaterThan(48);
  });
});

describe("DOM colgroup balancing", () => {
  it("applies and clears colgroups on Preview Only and TipTap tables, and skips front-matter / manually resized tables", () => {
    const host = document.createElement("div");
    host.innerHTML = [
      '<table data-front-matter=""><tbody><tr><th>title</th><td>Long value that should not be touched by column balancing at all</td></tr></tbody></table>',
      `<table data-markdown-table="">
        <thead><tr><th>Dimension</th><th>Option A: Dedicated Engine</th><th>Option B: Native Cloud Tables</th></tr></thead>
        <tbody><tr><td>Co-location</td><td>Runs 1 FE + 1 BE + 200 GiB PVC in cluster</td><td>Zero DB ops; co-located with ClusterState, EventTelemetry.PartitionUsageByDirectory (tombstones!), and MetricsStore.AccountSummaryV3</td></tr></tbody>
      </table>`,
      `<table data-col-resized="fill">
        <colgroup data-md-colgroup=""><col data-md-col="" style="--md-col-width: 20%"><col data-md-col="" style="--md-col-width: 40%"><col data-md-col="" style="--md-col-width: 40%"></colgroup>
        <thead><tr><th>Dimension</th><th>Option A</th><th>Option B</th></tr></thead>
        <tbody><tr><td>Co-location</td><td>Runs 1 FE + 1 BE</td><td>Zero DB ops; co-located with EventTelemetry.PartitionUsageByDirectory and MetricsStore.AccountSummaryV3</td></tr></tbody>
      </table>`,
      `<table>
        <colgroup><col><col><col></colgroup>
        <tbody>
          <tr><th>Dimension</th><th>Option A: Dedicated Engine</th><th>Option B: Native Cloud Tables</th></tr>
          <tr><td>Co-location</td><td>Runs 1 FE + 1 BE + 200 GiB PVC in cluster</td><td>Zero DB ops; co-located with ClusterState, EventTelemetry.PartitionUsageByDirectory (tombstones!), and MetricsStore.AccountSummaryV3</td></tr>
        </tbody>
      </table>`,
    ].join("");

    syncBalancedTableColumns(host, true, 880);
    const [frontMatter, previewTable, manuallyResized, tiptapTable] = [...host.querySelectorAll("table")];

    expect(frontMatter!.hasAttribute("data-col-balanced")).toBe(false);
    expect(manuallyResized!.hasAttribute("data-col-balanced")).toBe(false);
    expect(manuallyResized!.dataset.colResized).toBe("fill");

    // Preview Only table gets its own colgroup.
    expect(previewTable!.hasAttribute("data-col-balanced")).toBe(true);
    expect(previewTable!.querySelectorAll("colgroup[data-md-auto-colgroup] > col[data-md-auto-col]")).toHaveLength(3);

    // TipTap table reuses its existing colgroup without creating a duplicate.
    expect(tiptapTable!.hasAttribute("data-col-balanced")).toBe(true);
    expect(tiptapTable!.querySelectorAll("colgroup")).toHaveLength(1);
    expect(tiptapTable!.querySelectorAll("colgroup > col[data-md-auto-col]")).toHaveLength(3);

    // Disabling clears both cleanly without removing TipTap's <col> elements.
    syncBalancedTableColumns(host, false);
    expect(previewTable!.hasAttribute("data-col-balanced")).toBe(false);
    expect(previewTable!.querySelector("colgroup")).toBeNull();

    expect(tiptapTable!.hasAttribute("data-col-balanced")).toBe(false);
    expect(tiptapTable!.querySelectorAll("colgroup > col")).toHaveLength(3);
    expect(tiptapTable!.querySelectorAll("col[data-md-auto-col]")).toHaveLength(0);

    // Direct single-table clear helper is idempotent.
    balanceTableColumns(previewTable!, host, 880);
    expect(previewTable!.hasAttribute("data-col-balanced")).toBe(true);
    clearBalancedTableColumns(previewTable!);
    clearBalancedTableColumns(previewTable!);
    expect(previewTable!.hasAttribute("data-col-balanced")).toBe(false);
  });
});
