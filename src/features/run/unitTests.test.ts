import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DotnetTestDiscovery, RunConfig } from "@/platform/ipc";

const discovery = vi.hoisted(() => new Map<string, DotnetTestDiscovery>());
const executed = vi.hoisted(() => [] as Array<{ id: string; arg: unknown }>);
const refreshes = vi.hoisted(() => [] as boolean[]);
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      runDotnetDiscoverTests: async (project: string, _framework: string, refresh: boolean) => {
        refreshes.push(refresh);
        const found = discovery.get(project);
        return found ? { status: "ok", data: found } : { status: "error", error: { kind: "invalid", message: "no" } };
      },
      cancelRequest: async () => {},
    },
  };
});
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: async (id: string, arg: unknown) => {
    executed.push({ id, arg });
  },
}));

import { TestResults, nodeStatus } from "./testing";
import { useRun } from "./store";
import {
  applyRun,
  classPath,
  discover,
  resetUnitTests,
  runUnitTests,
  selection,
  testPath,
  useUnitTests,
} from "./unitTests";

const config = (project: string, extra: Partial<RunConfig> = {}): RunConfig => ({
  id: `dotnet:${project}:test:`,
  name: project,
  kind: "dotnet-test",
  command: "dotnet",
  args: ["test", project],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: "netcoredbg",
  params: { project, framework: "net10.0" },
  ...extra,
});

const XUNIT = "XUnit.Tests/XUnit.Tests.csproj";
const BROKEN = "Broken.Tests/Broken.Tests.csproj";
const DLL = "/repo/XUnit.Tests/bin/Debug/net10.0/XUnit.Tests.dll";
const test = (className: string, method: string, testCase: string | null = null) => ({
  className,
  method,
  case: testCase,
  file: null,
  line: null,
});

const names = (nodes: readonly { name: string; children: readonly unknown[] }[]): unknown[] =>
  nodes.map((n) => (n.children.length ? { [n.name]: names(n.children as typeof nodes) } : n.name));

beforeEach(() => {
  resetUnitTests();
  executed.length = 0;
  refreshes.length = 0;
  discovery.clear();
  discovery.set(XUNIT, {
    targetPath: DLL,
    error: null,
    tests: [
      test("Shop.Tests.CartTests", "SumsPrices"),
      test("Shop.Tests.CartTests", "KeepsPositiveTotals"),
      test("Shop.Tests.CartTests+Discounts", "TakesTenPercentFromHundred"),
      test("Global", "Runs"),
    ],
  });
  discovery.set(BROKEN, { targetPath: "", error: "BrokenTests.cs(9,40): error CS0103", tests: [] });
  useRun.setState({
    loaded: true,
    temporary: [],
    configs: [
      config(XUNIT),
      config(BROKEN),
      // A solution's configuration and a project's second one are not listed again.
      config("Tests.slnx"),
      config(XUNIT, { id: "dotnet:XUnit.Tests:test:profile" }),
      // A configuration the user made is not a discovered project.
      config("Other/Other.csproj", { detected: false }),
    ],
  });
});

describe("unit tests tree", () => {
  it("splits namespaces and nested classes", () => {
    expect(classPath("Shop.Tests.CartTests+Discounts")).toEqual(["Shop.Tests", "CartTests", "Discounts"]);
    expect(classPath("Global")).toEqual(["Global"]);
    expect(testPath("P", "A.B", "M", "M(1)")).toEqual(["P", "A", "B", "M", "M(1)"]);
    expect(testPath("P", "A.B", "M", "M")).toEqual(["P", "A", "B", "M"]);
  });

  it("lists each test project's tests, project › namespace › class › test", async () => {
    await discover();
    const s = useUnitTests.getState();
    expect(s.discovering).toBe(false);
    expect(s.projects.map((p) => [p.name, p.error])).toEqual([
      ["Broken.Tests", "BrokenTests.cs(9,40): error CS0103"],
      ["XUnit.Tests", null],
    ]);
    expect(names(s.results.roots)).toEqual([
      "Broken.Tests",
      {
        "XUnit.Tests": [
          { Global: ["Runs"] },
          {
            "Shop.Tests": [
              { CartTests: ["KeepsPositiveTotals", "SumsPrices", { Discounts: ["TakesTenPercentFromHundred"] }] },
            ],
          },
        ],
      },
    ]);
  });

  it("builds the projects only on Refresh; otherwise unchanged assemblies keep their listing (#9160)", async () => {
    await discover();
    expect(refreshes).toEqual([false, false]);
    await discover(true);
    expect(refreshes).toEqual([false, false, true, true]);
  });

  it("runs a node's tests only, one run per project", async () => {
    await discover();
    const { results } = useUnitTests.getState();
    const id = (...path: string[]) => results.node(path).id;
    const cart = id("XUnit.Tests", "Shop.Tests", "CartTests");
    expect([...selection([cart]).values()]).toEqual([
      [
        "Shop.Tests.CartTests.KeepsPositiveTotals",
        "Shop.Tests.CartTests.SumsPrices",
        "Shop.Tests.CartTests+Discounts.TakesTenPercentFromHundred",
      ],
    ]);
    expect([...selection([id("XUnit.Tests")]).values()]).toEqual([null]);

    await runUnitTests([id("XUnit.Tests", "Shop.Tests", "CartTests", "Discounts")], "coverage");
    expect(executed).toHaveLength(1);
    expect(executed[0]!.id).toBe("run.withExecutor");
    const launched = (executed[0]!.arg as { config: RunConfig }).config;
    expect(launched.kind).toBe("dotnet-test");
    expect(JSON.parse(launched.params!.testMethods!)).toEqual([
      "Shop.Tests.CartTests+Discounts.TakesTenPercentFromHundred",
    ]);
    // The node shows it is running until the run reports.
    expect(nodeStatus(results.node(["XUnit.Tests", "Shop.Tests", "CartTests", "Discounts"]))).toBe("running");
  });

  it("keeps the last results on the nodes, also after discovering again", async () => {
    await discover();
    const { results } = useUnitTests.getState();
    await runUnitTests([results.node(["XUnit.Tests", "Shop.Tests", "CartTests"]).id], "run");
    const run = new TestResults();
    run.apply([
      { type: "result", path: [DLL, "Shop.Tests.CartTests", "SumsPrices"], status: "failed", durationMs: 3 },
      { type: "output", path: [DLL, "Shop.Tests.CartTests", "SumsPrices"], line: "Assert.Equal() Failure" },
      // xUnit's theory cases come with their results.
      {
        type: "result",
        path: [DLL, "Shop.Tests.CartTests", "KeepsPositiveTotals", "KeepsPositiveTotals(price: 1)"],
        status: "passed",
      },
    ]);
    applyRun({ config: config(XUNIT) }, run);
    const after = () => useUnitTests.getState().results;
    const sums = () => after().node(["XUnit.Tests", "Shop.Tests", "CartTests", "SumsPrices"]);
    expect(sums().own).toBe("failed");
    expect(sums().output).toEqual(["Assert.Equal() Failure"]);
    expect(nodeStatus(after().node(["XUnit.Tests", "Shop.Tests", "CartTests", "KeepsPositiveTotals"]))).toBe("passed");
    // The run did not report this one: it gets back the status it had.
    expect(
      after().node(["XUnit.Tests", "Shop.Tests", "CartTests", "Discounts", "TakesTenPercentFromHundred"]).own,
    ).toBe(null);

    await discover();
    expect(sums().own).toBe("failed");
    expect(sums().durationMs).toBe(3);
    expect(
      after().node(["XUnit.Tests", "Shop.Tests", "CartTests", "KeepsPositiveTotals", "KeepsPositiveTotals(price: 1)"])
        .own,
    ).toBe("passed");
    // A case reruns its test.
    const testCase = after().node([
      "XUnit.Tests",
      "Shop.Tests",
      "CartTests",
      "KeepsPositiveTotals",
      "KeepsPositiveTotals(price: 1)",
    ]).id;
    expect([...selection([testCase]).values()]).toEqual([["Shop.Tests.CartTests.KeepsPositiveTotals"]]);
  });

  it("drops the tests of a removed test", async () => {
    await discover();
    discovery.set(XUNIT, { targetPath: DLL, error: null, tests: [test("Shop.Tests.CartTests", "SumsPrices")] });
    await discover();
    expect(names(useUnitTests.getState().results.roots)).toEqual([
      "Broken.Tests",
      { "XUnit.Tests": [{ "Shop.Tests": [{ CartTests: ["SumsPrices"] }] }] },
    ]);
  });
});
