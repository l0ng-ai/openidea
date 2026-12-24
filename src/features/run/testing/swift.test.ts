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

  describe("with text on the lines of the results", () => {
    const record = (kind: string, test: string) =>
      `{"kind":"event","payload":{"instant":{"absolute":1},"kind":"${kind}","messages":[{"symbol":"default","text":"{\\"version\\":0}"}],"testID":"M.S\\/${test}\\/F.swift:3:4"},"version":0}`;
    const ended = (test: string) => ({
      type: "result",
      path: ["M", "S", test],
      status: "passed",
      durationMs: undefined,
    });
    const show = (text: string) => {
      const output = new SwiftTestOutput(() => {});
      return [...output.feed(text), ...output.end()].map((c) => c.text).join("");
    };

    it.each([
      ["before a record", `hello${record("testEnded", "a()")}`, "hello"],
      ["after a record", `${record("testEnded", "a()")}✔ Test a() passed`, "✔ Test a() passed\n"],
      ["around a record", `x{${record("testEnded", "a()")}y}`, "x{y}\n"],
    ])("reads a result with text %s", (_name, line, shown) => {
      expect(swiftParser().feed(line)).toEqual([ended("a()")]);
      expect(show(line + "\n")).toBe(shown);
    });

    it("reads two records on one line", () => {
      const line = `p1${record("testEnded", "a()")}p2${record("testEnded", "b()")}`;
      expect(swiftParser().feed(line)).toEqual([ended("a()"), ended("b()")]);
      expect(show(line + "\n\nnext\n")).toBe("p1p2\nnext\n");
    });

    it.each([
      ['{"kind":"event","payload":{"kind":"testEnded"'],
      ['{"kind":"event","payload":{oops},"version":0}'],
      ['{"kind":"order","payload":{"id":1},"version":0}'],
      ['{"log":{"kind":"event","payload":{"a":1},"version":1}}'],
    ])("leaves other JSON in the console: %s", (line) => {
      expect(swiftParser().feed(line)).toEqual([]);
      expect(show(line + "\n")).toBe(line + "\n");
    });

    it("reads a record after the start of a broken one", () => {
      const line = `{"kind":"event","payload":{"kin${record("testEnded", "a()")}`;
      expect(swiftParser().feed(line)).toEqual([ended("a()")]);
      expect(show(line + "\n")).toBe('{"kind":"event","payload":{"kin');
    });

    it("reads XCTest results after text a test printed without a newline", () => {
      // swift-corelibs-xctest, Swift 6.1 on Linux.
      const events = parseAll(
        swiftParser(),
        [
          "setup Test Case 'XC.testA' started at 2026-12-23 18:21:24.276",
          "helloTest Case 'XC.testA' passed (0.001 seconds)",
          "Test Case 'XC.testB' started at 2026-12-23 18:21:24.276",
          'dots.../w/Tests/TallyTests/X.swift:5: error: XC.testB : XCTAssertEqual failed: ("1") is not equal to ("2") - ',
          "Test Case 'XC.testB' failed (0.0 seconds)",
          "helloTest Case '-[M.XC testC]' started.",
          "helloTest Case '-[M.XC testC]' passed (0.002 seconds).",
        ].join("\n"),
      );
      const path = ["XC", "testB"];
      expect(events).toEqual([
        { type: "start", path: ["XC", "testA"] },
        { type: "result", path: ["XC", "testA"], status: "passed", durationMs: 1 },
        { type: "start", path },
        { type: "location", path, location: { path: "/w/Tests/TallyTests/X.swift", line: 5, resolve: "path" } },
        { type: "output", path, line: 'XCTAssertEqual failed: ("1") is not equal to ("2") - ' },
        {
          type: "result",
          path,
          status: "failed",
          durationMs: 0,
          comparison: { expected: "1", actual: "2", labels: { expected: "Left", actual: "Right" } },
        },
        { type: "start", path: ["M", "XC", "testC"] },
        { type: "result", path: ["M", "XC", "testC"], status: "passed", durationMs: 2 },
      ]);
    });

    it.each(["C:\\w\\X.swift", "C:/w/X.swift"])("keeps the Windows path %s of an XCTest failure", (path) => {
      const [at] = swiftParser().feed(`${path}:5: error: XC.testB : failed - a/b`);
      expect(at).toMatchObject({ type: "location", location: { path, line: 5 } });
    });

    it("does not take quoted XCTest lines for results", () => {
      const parser = swiftParser();
      const quoted = "Test Case 'A.b' passed (0.1 seconds)";
      expect(parser.feed(`expected: ${quoted}`)).toEqual([]);
      parser.feed("Test Case 'XC.testA' started at 2026-12-23 18:21:24.276");
      expect(parser.feed(`expected: ${quoted}`)).toEqual([]);
      expect(parser.feed("expected: Test Case 'A.b' started.")).toEqual([]);
      expect(parser.feed(`/w/X.swift:5: error: XC.testA : failed - got ${quoted}`)).toEqual([
        { type: "location", path: ["XC", "testA"], location: { path: "/w/X.swift", line: 5, resolve: "path" } },
        { type: "output", path: ["XC", "testA"], line: `failed - got ${quoted}` },
      ]);
      expect(parser.feed("okTest Case 'XC.testA' failed (0.1 seconds)")).toMatchObject([{ status: "failed" }]);
    });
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
