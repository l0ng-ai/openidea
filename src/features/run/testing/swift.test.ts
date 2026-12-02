import { describe, expect, it } from "vitest";
import { createTestParser, frameworkFor, parseAll, withTestReporting } from "./index";
import { TestResults } from "./index";
import { matchesTarget } from "./states";
import { SwiftTestOutput, swiftParser, swiftTestPath, withSwiftEventStream } from "./swift";
// `swift test` of fixtures/swiftpm-app (Swift 6.4), stdout and stderr, with the event stream on stdout.
import run from "./fixtures/swift-test.txt?raw";

function results(text: string) {
  const r = new TestResults();
  r.apply(parseAll(swiftParser(), text));
  return r;
}

const leaf = (r: TestResults, ...path: string[]) => r.get(path.join("\u0000"));

describe("swift test", () => {
  it("roots XCTest and Swift Testing results at the test module", () => {
    const r = results(run);
    expect(r.roots.map((n) => n.name)).toEqual(["TallyTests"]);
    expect(leaf(r, "TallyTests", "TallyXCTests", "testTotalAddsPrices")?.own).toBe("passed");
    expect(leaf(r, "TallyTests", "TallyXCTests", "testDeliberatelyFails")?.own).toBe("failed");
    expect(leaf(r, "TallyTests", "TallySuite", "addsPrices()")?.own).toBe("passed");
    expect(leaf(r, "TallyTests", "TallySuite", "singlePrice()")?.own).toBe("passed");
    expect(leaf(r, "TallyTests", "TallySuite", "deliberatelyFails()")?.own).toBe("failed");
    expect(leaf(r, "TallyTests", "freeFunctionTest()")?.own).toBe("passed");
  });

  it("keeps failure messages and source locations", () => {
    const r = results(run);
    const xc = leaf(r, "TallyTests", "TallyXCTests", "testDeliberatelyFails")!;
    expect(xc.output).toContain('XCTAssertEqual failed: ("4") is not equal to ("5")');
    expect(xc.location).toMatchObject({ path: "/work/tally/Tests/TallyTests/TallyXCTests.swift", line: 16 });
    const st = leaf(r, "TallyTests", "TallySuite", "deliberatelyFails()")!;
    expect(st.output).toContain("Expectation failed: total([1]) == 2");
    expect(st.location).toMatchObject({ path: "/work/tally/Tests/TallyTests/TallySwiftTests.swift", line: 16, col: 6 });
  });

  it("reads skipped tests and ignores known issues", () => {
    const events = parseAll(
      swiftParser(),
      [
        '{"kind":"test","payload":{"id":"M.S","kind":"suite","name":"S"},"version":0}',
        '{"kind":"event","payload":{"kind":"testSkipped","testID":"M.S/off()/F.swift:3:4","messages":[]},"version":0}',
        '{"kind":"event","payload":{"kind":"testStarted","testID":"M.S/known()/F.swift:5:4","instant":{"absolute":1}},"version":0}',
        '{"kind":"event","payload":{"kind":"issueRecorded","testID":"M.S/known()/F.swift:5:4","issue":{"isKnown":true}},"version":0}',
        '{"kind":"event","payload":{"kind":"testEnded","testID":"M.S/known()/F.swift:5:4","instant":{"absolute":1.5}},"version":0}',
        '{"kind":"event","payload":{"kind":"testEnded","testID":"M.S","messages":[]},"version":0}',
        "Test Case 'Calc.testSkip' skipped (0.001 seconds)",
      ].join("\n"),
    );
    expect(events).toContainEqual({ type: "result", path: ["M", "S", "off()"], status: "skipped" });
    expect(events).toContainEqual({ type: "result", path: ["M", "S", "known()"], status: "passed", durationMs: 500 });
    expect(events).toContainEqual({ type: "result", path: ["Calc", "testSkip"], status: "skipped", durationMs: 1 });
    expect(events.some((e) => "path" in e && e.path.join("/") === "M/S")).toBe(false);
  });

  it("matches gutter targets, which name no module or argument list", () => {
    expect(matchesTarget(["TallyTests", "TallySuite", "addsPrices()"], { path: ["TallySuite", "addsPrices"] })).toBe(
      true,
    );
    expect(matchesTarget(["TallyTests", "freeFunctionTest()"], { path: ["freeFunctionTest"] })).toBe(true);
    expect(matchesTarget(["TallyTests", "TallyXCTests", "testX"], { path: ["TallyXCTests", "testX"] })).toBe(true);
  });

  it("splits test IDs into module, types and function", () => {
    expect(swiftTestPath("TallyTests.Outer/Inner/each(n:)/TallySwiftTests.swift:26:10")).toEqual([
      "TallyTests",
      "Outer",
      "Inner",
      "each(n:)",
    ]);
    expect(swiftTestPath("TallyTests.freeFunctionTest()/TallySwiftTests.swift:20:2")).toEqual([
      "TallyTests",
      "freeFunctionTest()",
    ]);
  });

  it("hides the event stream from the console", () => {
    const shown = new SwiftTestOutput(() => {}).feed(run);
    const text = shown.map((c) => c.text).join("");
    expect(text).not.toContain('{"kind":');
    expect(text).toContain("Test addsPrices() passed");
  });

  it("is picked for swift test and adds the event stream once", () => {
    const config = { kind: "swift", command: "swift", args: ["test", "--filter", "X"] };
    expect(frameworkFor(config)).toBe("swift");
    expect(frameworkFor({ kind: "swift", command: "swift", args: ["main.swift"] })).toBe("auto");
    expect(frameworkFor({ kind: "shell", command: "/usr/bin/swift", args: ["test"] })).toBe("swift");
    expect(createTestParser(config)).toBeDefined();
    const args = withSwiftEventStream(config.args, false);
    expect(args).toEqual([
      "test",
      "--filter",
      "X",
      "--experimental-event-stream-output",
      "/dev/stdout",
      "--experimental-event-stream-version",
      "0",
    ]);
    expect(withSwiftEventStream(args, false)).toEqual(args);
    expect(withSwiftEventStream(config.args, true)).toEqual(config.args);
    expect(withTestReporting(config).args.length).toBeGreaterThanOrEqual(3);
  });
});
