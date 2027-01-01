import { describe, expect, it } from "vitest";
import { computeBalancedColumnPercents, syncBalancedTableColumns } from "./tableAutoBalance";
import { applyTableColumnWidths, clearTableColumnWidths } from "./tableColumnWidths";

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

describe("syncBalancedTableColumns", () => {
  const long =
    "Zero DB ops; co-located with ClusterState, EventTelemetry.PartitionUsageByDirectory (tombstones!), and MetricsStore.AccountSummaryV3";
  const table = (cell: string, colgroup = "") =>
    `<table>${colgroup}<tbody><tr><th>Dimension</th><th>Option A</th><th>Option B</th></tr>
      <tr><td>Co-location</td><td>${cell}</td><td>${long}</td></tr></tbody></table>`;
  const block = (html: string) => `<div data-line="0">${html}</div>`;
  const sync = (html: string) => {
    const host = document.createElement("div");
    host.innerHTML = html;
    syncBalancedTableColumns(host, 880);
    return host;
  };
  const balanced = (html: string) => sync(html).querySelector("table")!.hasAttribute("data-col-balanced");

  it("gives a preview table a colgroup and takes it away once the table fits", () => {
    const host = sync(block(table("Runs in the cluster")));
    expect(host.querySelectorAll("colgroup[data-md-auto-colgroup] > col[data-md-auto-col]")).toHaveLength(3);
    syncBalancedTableColumns(host, 4000);
    expect(host.querySelector("colgroup, [data-col-balanced]")).toBeNull();
  });

  it("reuses the colgroup of a rich editor table and leaves its columns in place", () => {
    const own = "<colgroup><col><col><col></colgroup>";
    const host = sync(`<div class="tableWrapper">${table("Runs in the cluster", own)}</div>`);
    expect(host.querySelectorAll("colgroup")).toHaveLength(1);
    expect(host.querySelectorAll("col[data-md-auto-col]")).toHaveLength(3);
    syncBalancedTableColumns(host, 4000);
    expect(host.querySelectorAll("colgroup > col")).toHaveLength(3);
    expect(host.querySelector("[data-md-auto-col], [data-col-balanced]")).toBeNull();
  });

  it("keeps the browser's layout for tables that cannot scroll in a block of their own", () => {
    expect(balanced(block(`<ul><li>${table("Text")}</li></ul>`))).toBe(false);
    expect(balanced(block(`<blockquote>${table("Text")}</blockquote>`))).toBe(false);
  });

  it("keeps the browser's layout for content its text does not measure", () => {
    expect(balanced(block(table("Text")))).toBe(true);
    expect(balanced(block(table('<img data-src="shot.png">')))).toBe(false);
    expect(balanced(block(table('<span data-math="inline">x^2</span>')))).toBe(false);
    expect(balanced(block(table('<span class="react-renderer node-image"></span>')))).toBe(false);
    expect(balanced(block(table("Text").replace("<table", '<table data-front-matter=""')))).toBe(false);
    expect(balanced(block(table("Text").replace("<td>", '<td rowspan="2">')))).toBe(false);
    expect(balanced(block(table('Text<img class="ProseMirror-separator" alt="">')))).toBe(true);
  });

  it("measures the lines of a cell with line breaks one by one", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `short item ${i}`).join("<br>");
    const compact = `<table><tbody><tr><th>Name</th><th>Items</th></tr><tr><td>a</td><td>${lines}</td></tr></tbody></table>`;
    expect(balanced(block(compact))).toBe(false);
  });

  it("skips user-resized tables without touching their colgroup when balancing runs again (balance -> drag -> pane resize)", () => {
    const host = sync(block(table("Runs in the cluster")));
    const el = host.querySelector("table")!;
    expect(el.hasAttribute("data-col-balanced")).toBe(true);
    expect(el.querySelectorAll(":scope > colgroup > col")).toHaveLength(3);

    // User drags a balanced table -> custom widths take over the colgroup.
    applyTableColumnWidths(el, { mode: "fill", values: [20, 50, 30] });
    expect(el.dataset.colResized).toBe("fill");
    expect(el.hasAttribute("data-col-balanced")).toBe(false);

    // Pane resizes wider (table would now fit without auto-balance) and narrower -> resized colgroup stays untouched.
    syncBalancedTableColumns(host, 4000);
    syncBalancedTableColumns(host, 640);
    expect(el.dataset.colResized).toBe("fill");
    expect(el.hasAttribute("data-col-balanced")).toBe(false);
    expect(
      [...el.querySelectorAll<HTMLElement>(":scope > colgroup > col[data-md-col]")].map((c) =>
        c.style.getPropertyValue("--md-col-width"),
      ),
    ).toEqual(["20%", "50%", "30%"]);

    // Resetting clears the resized widths so balancing takes effect again cleanly.
    clearTableColumnWidths(el);
    syncBalancedTableColumns(host, 880);
    expect(el.dataset.colResized).toBeUndefined();
    expect(el.hasAttribute("data-col-balanced")).toBe(true);
    expect(el.querySelectorAll(":scope > colgroup[data-md-auto-colgroup] > col[data-md-auto-col]")).toHaveLength(3);
  });
});
