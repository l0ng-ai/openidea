import { describe, expect, it } from "vitest";
import { TestResults } from "./results";
import { testsConfig } from "./rerun";
import { XcodeReports, xcresultEvents } from "./xcode";
import { frameworkFor } from "./index";
import report from "./fixtures/xcresult-tests.json?raw";
import type { RunConfig } from "@/platform/ipc";

describe("xcresultEvents", () => {
  it("reports XCTest and Swift Testing results with failure messages and locations", () => {
    const events = xcresultEvents(report);
    const results = events.filter((e) => e.type === "result").map((e) => [e.path.join("/"), e.status]);
    expect(results).toEqual([
      ["DemoTests/MathTests/testAddFails", "failed"],
      ["DemoTests/MathTests/testAddPasses", "passed"],
      ["DemoTests/MathTests/testSkipped", "skipped"],
      ["DemoTests/SwiftTestingTests/addition()", "passed"],
      ["DemoTests/SwiftTestingTests/failing()", "failed"],
    ]);
    const failing = ["DemoTests", "SwiftTestingTests", "failing()"];
    expect(events).toContainEqual({ type: "output", path: failing, line: "Expectation failed: sum(1, 1) == 3" });
    expect(events).toContainEqual({
      type: "location",
      path: failing,
      location: { path: "/Users/dev/Demo/DemoTests/SwiftTestingTests.swift", line: 10, resolve: "path" },
    });
    expect(events).toContainEqual({
      type: "output",
      path: ["DemoTests", "MathTests", "testSkipped"],
      line: "Test skipped - not today",
    });

    const tree = new TestResults();
    tree.apply(events);
    expect(tree.counts()).toMatchObject({ passed: 2, failed: 2, skipped: 1 });
  });

  it("rejects output that is not a test report", () => {
    expect(() => xcresultEvents("{}")).toThrow();
  });
});

describe("XcodeReports", () => {
  it("takes the result bundle path printed after the run", () => {
    const reports = new XcodeReports();
    for (const line of ["Test session results, code coverage, and logs:", "\t/tmp/a/r.xcresult", "** TEST FAILED **"])
      reports.feed(line);
    expect(reports.bundle).toBe("/tmp/a/r.xcresult");
  });
});

describe("Xcode reruns", () => {
  it("selects tests with -only-testing", () => {
    const config = {
      id: "xcode:test:Demo.xcodeproj:Demo",
      name: "Test Demo",
      kind: "xcode-test",
      command: "xcodebuild",
      args: ["test", "-project", "Demo.xcodeproj", "-scheme", "Demo", "-only-testing:Old/Test"],
      env: {},
      detected: true,
      isTest: true,
    } as unknown as RunConfig;
    expect(frameworkFor(config)).toBe("xcode");
    const rerun = testsConfig(
      config,
      [
        ["DemoTests", "MathTests", "testAddFails"],
        ["DemoTests", "SwiftTestingTests", "failing()"],
      ],
      "Failed: Test Demo",
    ) as RunConfig;
    expect(rerun.args).toEqual([
      "test",
      "-project",
      "Demo.xcodeproj",
      "-scheme",
      "Demo",
      "-only-testing:DemoTests/MathTests/testAddFails",
      "-only-testing:DemoTests/SwiftTestingTests/failing()",
    ]);
  });
});
