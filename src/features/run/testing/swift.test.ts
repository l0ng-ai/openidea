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

  describe("with tests ended by Test.cancel()", () => {
    // Swift 6.4, without the fields the tree doesn't read.
    const event = (kind: string, messages = "[]") =>
      `{"kind":"event","payload":{"instant":{"absolute":1,"since1970":2},"kind":"${kind}","messages":${messages},"testID":"M.S\\/a()\\/F.swift:3:4"},"version":0}`;
    const ended = (symbol: string, text: string) =>
      event("testEnded", JSON.stringify([{ symbol, text: `Test a() ${text}` }]));
    const cancelled = ended("skip", 'was cancelled after 0.001 seconds: "no network"');
    const own = (...lines: string[]) =>
      leaf(results([event("testStarted"), ...lines].join("\n")), "M", "S", "a()")?.own;

    it("skips the test", () => {
      expect(own(event("testCancelled"), cancelled)).toBe("skipped");
    });

    it("skips a test that a trait cancels before it starts", () => {
      expect(leaf(results(event("testCancelled")), "M", "S", "a()")?.own).toBe("skipped");
    });

    it("fails a test with an issue before or after the cancellation", () => {
      const issue = event("issueRecorded", '[{"symbol":"fail","text":"Expectation failed: 1 == 2"}]');
      const failed = ended("fail", "failed after 0.001 seconds with 1 issue.");
      expect(own(issue, event("testCancelled"), failed)).toBe("failed");
      expect(own(event("testCancelled"), issue, failed)).toBe("failed");
      expect(own(issue, event("testCancelled"), event("testEnded"))).toBe("failed");
    });

    it("passes a parameterized test with cancelled cases", () => {
      const passed = ended("pass", "with 3 test cases passed after 0.001 seconds.");
      expect(own(event("testCaseCancelled"), passed)).toBe("passed");
      expect(own(event("testCaseCancelled"), event("testEnded"))).toBe("passed");
      expect(own(event("testCancelled"), passed)).toBe("passed");
    });

    it("skips the test wherever the messages of its end are broken", () => {
      for (let i = cancelled.indexOf('"messages"'); i <= cancelled.indexOf('"testID"'); i++) {
        const broken = `${cancelled.slice(0, i)}✔ Test b() passed.\n${cancelled.slice(i)}`;
        expect(own(event("testCancelled"), broken), `at ${i}`).toBe("skipped");
      }
    });

    it("skips the test wherever the record of the cancellation is broken after its kind", () => {
      const record = event("testCancelled");
      for (let i = record.indexOf(',"messages"'); i <= record.indexOf('"testID"'); i++) {
        const broken = `${record.slice(0, i)}✔ Test b() passed.\n${record.slice(i)}`;
        expect(own(broken, event("testEnded")), `at ${i}`).toBe("skipped");
      }
    });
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

  describe("with records broken by other output", () => {
    const at = (test: string) => `"testID":"M.S\\/${test}\\/F.swift:3:4"},"version":0}`;
    const issue = (test: string, isKnown = false) =>
      `{"kind":"event","payload":{"_comments":[],"instant":{"absolute":1,"since1970":2},"issue":{"_backtrace":[{"address":4420228072}],"_expression":{"runtimeValue":"false","sourceCode":"s == \\"b\\""},"isKnown":${isKnown}},"kind":"issueRecorded","messages":[{"symbol":"${isKnown ? "passWithKnownIssue" : "fail"}","text":"Expectation failed: s == \\"b\\""},{"_indentation":1,"symbol":"details","text":"s → \\"a\\""}],${at(test)}`;
    /** Some toolchains leave the `messages` of a test empty. */
    const event = (kind: string, test: string, messages = "[]") =>
      `{"kind":"event","payload":{"instant":{"absolute":1,"since1970":2},"kind":"${kind}","messages":${messages},${at(test)}`;
    const breakAt = (record: string, before: string, text: string) => record.replace(before, () => text + before);
    const test = (r: TestResults, name = "a()") => leaf(r, "M", "S", name);
    const run = (...lines: string[]) =>
      results([event("testStarted", "a()"), ...lines, event("testEnded", "a()")].join("\n"));

    it.each([
      ["a line", "✘ Test b() failed after 0.003 seconds with 1 issue.\n"],
      ["several lines", '✘ Test b() recorded an issue: s == "c"\n↳ s → "d"\n\n'],
      ["text without a newline", "printed"],
    ])("reads an issue with %s inside", (_name, text) => {
      const r = run(breakAt(issue("a()"), "20228072", text));
      expect(test(r)?.own).toBe("failed");
      expect(test(r)?.output).toEqual(['Expectation failed: s == "b"', 's → "a"']);
    });

    it("fails the test wherever its issue is broken", () => {
      const record = issue("a()");
      const from = '{"kind":"event","payload":{'.length;
      for (let i = from; i <= record.indexOf('"testID"'); i++)
        expect(test(run(`${record.slice(0, i)}✔ Test b() passed.\n${record.slice(i)}`))?.own, `at ${i}`).toBe("failed");
    });

    it("keeps a known issue known wherever it is broken", () => {
      const record = issue("a()", true);
      for (let i = 0; i <= record.length; i++)
        expect(test(run(`${record.slice(0, i)}✔ Test b() passed.\n${record.slice(i)}`))?.own, `at ${i}`).toBe("passed");
    });

    it("drops only the message with the text inside", () => {
      const r = run(breakAt(issue("a()"), "failed: s", "✔ Test b() passed.\n"));
      expect(test(r)?.output).toEqual(['s → "a"']);
    });

    it.each(["a\tb", "C:\\work", "\u001b[1mbold"])("keeps the issue with %j inside a message", (text) => {
      const r = run(breakAt(issue("a()"), "failed: s", text));
      expect(test(r)).toMatchObject({ own: "failed", output: ['s → "a"'] });
    });

    it("does not take JSON a test prints for fields of the record", () => {
      const printed = '{"issue":{"id":1},"isKnown":true}\n';
      expect(test(run(breakAt(issue("a()"), "20228072", printed)))?.own).toBe("failed");
      const passed = [event("testStarted", "a()"), event("testEnded", "a()")].map((e) => breakAt(e, "since", printed));
      expect(test(results(passed.join("\n")))?.own).toBe("passed");
    });

    it("reads a broken end of a test", () => {
      const r = results([event("testStarted", "a()"), breakAt(event("testEnded", "a()"), "since", "x\n")].join("\n"));
      expect(test(r)).toMatchObject({ own: "passed", durationMs: 0 });
    });

    it("reads a record that starts on the line where a broken one ends", () => {
      const r = run(
        breakAt(issue("a()"), "20228072", "x\n") + breakAt(issue("b()"), "20228072", "y\n"),
        event("testEnded", "b()"),
      );
      expect([test(r)?.own, test(r, "b()")?.own]).toEqual(["failed", "failed"]);
    });

    it("does not join a record that never ends with a later one", () => {
      const cut = issue("a()").slice(0, 150);
      expect(test(run(cut, event("testStarted", "b()"), at("a()")))?.own).toBe("passed");
      expect(test(run(cut, breakAt(event("testStarted", "a()"), "since", "x\n")))?.own).toBe("passed");
    });

    it("takes a failure from the end of the test when the issue is lost", () => {
      const ended = event(
        "testEnded",
        "a()",
        '[{"symbol":"fail","text":"Test a() failed after 0.1 seconds with 1 issue."}]',
      );
      expect(test(results([event("testStarted", "a()"), ended].join("\n")))?.own).toBe("failed");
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
