import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SCENARIOS } from "../scenarios.ts";
import { evaluateGuard, guardScenarios, loadGuard, parseGuard, printGuardReport, type GuardConfig } from "./guard.ts";

const known = new Set(SCENARIOS.map((scenario) => scenario.id));
const budgets = resolve(import.meta.dirname, "../budgets.json");

const config: GuardConfig = {
  metrics: {
    "typing.mainThreadMsPerKey": { tolerance: 0.3, floor: 2 },
    "typing.missedFramePct": { tolerance: 0.3, floor: 1 },
  },
};

const result = (id: string, metrics: Record<string, number>) => [{ id, title: "", metrics }];

describe("parseGuard", () => {
  it("loads the guarded metrics from budgets.json and knows their scenarios", () => {
    const guard = loadGuard(budgets, known);
    expect(guardScenarios(guard)).toEqual(
      expect.arrayContaining(["startupInteractive", "typing", "scroll", "tabsMemory", "projectClose", "idle"]),
    );
    for (const key of Object.keys(guard.metrics)) {
      expect(known.has(key.slice(0, key.indexOf(".")))).toBe(true);
    }
  });

  it("applies the default tolerance and floor to each metric", () => {
    const guard = parseGuard(
      {
        ci: {
          tolerance: 0.25,
          floor: 3,
          metrics: { "typing.p95Ms": {}, "typing.maxMs": { tolerance: 0.5, floor: 0 } },
        },
      },
      new Set(["typing"]),
    );
    expect(guard.metrics["typing.p95Ms"]).toEqual({ tolerance: 0.25, floor: 3 });
    expect(guard.metrics["typing.maxMs"]).toEqual({ tolerance: 0.5, floor: 0 });
  });

  it.each([
    ["missing ci", {}, /ci guard configuration/],
    ["empty metrics", { ci: { metrics: {} } }, /at least one guarded metric/],
    ["unknown scenario", { ci: { metrics: { "nope.p95Ms": {} } } }, /unknown scenario/],
    ["bad key", { ci: { metrics: { p95Ms: {} } } }, /<scenario>\.<metric>/],
    ["non-object rule", { ci: { metrics: { "typing.p95Ms": true } } }, /must be an object/],
    ["negative tolerance", { ci: { metrics: { "typing.p95Ms": { tolerance: -0.1 } } } }, /tolerance must be/],
    ["nonfinite floor", { ci: { metrics: { "typing.p95Ms": { floor: "1" } } } }, /floor must be/],
  ])("rejects %s", (_name, raw, message) => {
    expect(() => parseGuard(raw, new Set(["typing"]))).toThrow(message);
  });
});

describe("evaluateGuard", () => {
  it("passes unchanged metrics and compares beyond tolerance and floor", () => {
    const base = result("typing", { mainThreadMsPerKey: 10, missedFramePct: 0 });
    const withinTolerance = result("typing", { mainThreadMsPerKey: 12.5, missedFramePct: 0 });
    expect(evaluateGuard(withinTolerance, base, config).passed).toBe(true);

    const regressed = result("typing", { mainThreadMsPerKey: 13.1, missedFramePct: 0 });
    const report = evaluateGuard(regressed, base, config);
    expect(report.passed).toBe(false);
    expect(report.regressions).toBe(1);
    expect(report.rows.find((row) => row.key === "typing.mainThreadMsPerKey")?.verdict).toBe("regressed");
  });

  it("uses the floor for small values and counts any increase above it from zero", () => {
    const floorConfig: GuardConfig = {
      metrics: {
        "typing.mainThreadMsPerKey": { tolerance: 0.3, floor: 1 },
        "typing.missedFramePct": { tolerance: 0.3, floor: 1 },
      },
    };
    const base = result("typing", { mainThreadMsPerKey: 2, missedFramePct: 0 });
    // +35 % but only +0.7, below the 1 ms floor.
    expect(
      evaluateGuard(result("typing", { mainThreadMsPerKey: 2.7, missedFramePct: 0.5 }), base, floorConfig).passed,
    ).toBe(true);
    const report = evaluateGuard(result("typing", { mainThreadMsPerKey: 3.1, missedFramePct: 1.2 }), base, floorConfig);
    expect(report.rows.map((row) => row.verdict)).toEqual(["regressed", "regressed"]);
  });

  it("marks improvements", () => {
    const base = result("typing", { mainThreadMsPerKey: 10, missedFramePct: 0 });
    const report = evaluateGuard(result("typing", { mainThreadMsPerKey: 5, missedFramePct: 0 }), base, config);
    expect(report.passed).toBe(true);
    expect(report.rows.find((row) => row.key === "typing.mainThreadMsPerKey")?.verdict).toBe("improved");
  });

  it("reports missing or nonfinite measurements as errors that a review cannot accept", () => {
    const base = result("typing", { mainThreadMsPerKey: 10, missedFramePct: 0 });
    const cases: Array<{ name: string; head: unknown; errors: number; message: RegExp }> = [
      { name: "missing head scenario", head: result("scroll", {}), errors: 2, message: /scenario result missing/ },
      {
        name: "missing head metric",
        head: result("typing", { mainThreadMsPerKey: 10 }),
        errors: 1,
        message: /metric missing or nonfinite/,
      },
      {
        name: "nonfinite head metric",
        head: result("typing", { mainThreadMsPerKey: NaN, missedFramePct: 0 }),
        errors: 1,
        message: /nonfinite/,
      },
    ];
    for (const { name, head, errors, message } of cases) {
      const report = evaluateGuard(head as never, base, config, { allowRegressions: true });
      expect(report.passed, name).toBe(false);
      expect(report.errors, name).toBe(errors);
      expect(report.reviewed, name).toBe(false);
      expect(report.rows.find((row) => row.verdict === "error")?.error).toMatch(message);
    }
    const missingBase = evaluateGuard(result("typing", { mainThreadMsPerKey: 10, missedFramePct: 0 }), [], config);
    expect(missingBase.errors).toBe(2);
    expect(missingBase.rows.find((row) => row.key === "typing.mainThreadMsPerKey")?.error).toBe(
      "baseline scenario missing",
    );
  });

  it("keeps regressions visible and passes only when review is explicitly allowed", () => {
    const base = result("typing", { mainThreadMsPerKey: 10, missedFramePct: 0 });
    const head = result("typing", { mainThreadMsPerKey: 30, missedFramePct: 0 });
    const reviewed = evaluateGuard(head, base, config, { allowRegressions: true });
    expect(reviewed.passed).toBe(true);
    expect(reviewed.reviewed).toBe(true);
    expect(reviewed.regressions).toBe(1);
    expect(reviewed.rows.find((row) => row.key === "typing.mainThreadMsPerKey")?.verdict).toBe("regressed");
  });
});

describe("printGuardReport", () => {
  const base = result("typing", { mainThreadMsPerKey: 10, missedFramePct: 0 });

  it("prints base, head, change, allowed bound and the review instructions", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const report = evaluateGuard(result("typing", { mainThreadMsPerKey: 20, missedFramePct: 0 }), base, config);
      const markdown = printGuardReport(report, { date: "2026-01-01T00:00:00.000Z" });
      expect(markdown).toContain("| typing.mainThreadMsPerKey | 10.0 | 20.0 | +100.0% | 13.0 | REGRESSED |");
      expect(markdown).toContain("**FAIL**");
      expect(markdown).toContain("perf-reviewed");
      expect(spy.mock.calls.flat().join("\n")).toContain("REGRESSED");
    } finally {
      spy.mockRestore();
    }
  });

  it("states when regressions were accepted by review", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const report = evaluateGuard(result("typing", { mainThreadMsPerKey: 20, missedFramePct: 0 }), base, config, {
        allowRegressions: true,
      });
      const markdown = printGuardReport(report, {});
      expect(markdown).toContain("REGRESSED");
      expect(markdown).toContain("accepted via the `perf-reviewed` label");
    } finally {
      spy.mockRestore();
    }
  });
});
