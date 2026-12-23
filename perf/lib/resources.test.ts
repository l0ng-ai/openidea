// @vitest-environment node
import { expect, test } from "vitest";
import {
  cpuPercentBetween,
  parseCpuTime,
  parseProcessTable,
  sampleProcessTree,
  summarizeProcessTree,
} from "./resources.ts";

test("parses ps CPU times in all clock forms", () => {
  expect(parseCpuTime("0:00.05")).toBeCloseTo(0.05);
  expect(parseCpuTime("01:02.50")).toBeCloseTo(62.5);
  expect(parseCpuTime("01:02:03")).toBe(3723);
  expect(parseCpuTime("2-01:02:03")).toBe(2 * 86_400 + 3723);
  expect(parseCpuTime("")).toBeNaN();
  expect(parseCpuTime("abc")).toBeNaN();
});

test("parses a ps table and skips malformed lines", () => {
  const entries = parseProcessTable(
    ["  100   1  20480 0:01.50", "  101 100  10240 01:02", "bad line", "  102 101  5120 0:00.25", ""].join("\n"),
  );
  expect(entries).toEqual([
    { pid: 100, ppid: 1, rssKb: 20480, cpuSeconds: 1.5 },
    { pid: 101, ppid: 100, rssKb: 10240, cpuSeconds: 62 },
    { pid: 102, ppid: 101, rssKb: 5120, cpuSeconds: 0.25 },
  ]);
});

test("sums only the root process and its descendants", () => {
  const entries = parseProcessTable(
    [
      "  1   0   1000 0:00.10",
      "  100   1  20480 0:01.50",
      "  101 100  10240 01:02",
      "  102 101  5120 0:00.25",
      "  200   1  99999 9:59.00",
    ].join("\n"),
  );
  const sample = summarizeProcessTree(entries, 100);
  expect(sample).toEqual({
    pids: [100, 101, 102],
    processCount: 3,
    rssMb: (20480 + 10240 + 5120) / 1024,
    cpuSeconds: 1.5 + 62 + 0.25,
  });
  expect(summarizeProcessTree(entries, 999)).toBeNull();
});

test("missing root or unreadable table yields no sample", () => {
  expect(sampleProcessTree(100, () => "  1 0 100 0:00")).toBeNull();
  expect(
    sampleProcessTree(100, () => {
      throw new Error("ps unavailable");
    }),
  ).toBeNull();
  expect(sampleProcessTree(null)).toBeNull();
});

test("process CPU share is measured over wall time", () => {
  expect(cpuPercentBetween({ cpuSeconds: 1 }, { cpuSeconds: 1.5 }, 1000)).toBe(50);
  expect(cpuPercentBetween({ cpuSeconds: 1 }, { cpuSeconds: 1 }, 1000)).toBe(0);
  expect(cpuPercentBetween({ cpuSeconds: 1 }, { cpuSeconds: 2 }, 0)).toBeNaN();
});
