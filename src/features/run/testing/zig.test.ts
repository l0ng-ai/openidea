import { describe, expect, it } from "vitest";
import { createTestParser, frameworkFor, parseAll, withTestReporting } from "./index";
import { TestResults, type TestOutputParser } from "./index";
import { zigParser } from "./zig";

function results(parser: TestOutputParser, text: string) {
  const r = new TestResults();
  r.apply(parseAll(parser, text));
  return r;
}

function leaf(r: TestResults, ...path: string[]) {
  return r.get(path.join("\u0000"));
}

const FAILING_RUN = `1/3 calc.test.adds two numbers...OK
2/3 calc.test.fails on purpose...expected 7, found 5
FAIL (TestExpectedEqual)
/Users/me/.zvm/0.16.0/lib/std/testing.zig:118:17: 0x10262da43 in expectEqualInner__anon_36302 (test)
                return error.TestExpectedEqual;
                ^
/Users/me/.zvm/0.16.0/lib/std/testing.zig:83:5: 0x10262dae3 in expectEqual (test)
    return expectEqualInner(T, expected, actual);
    ^
/work/app/src/calc.zig:12:5: 0x10262db23 in test.fails on purpose (test)
    try std.testing.expectEqual(@as(u32, 7), add(2, 3));
    ^
3/3 calc.test.printing helper...boom
OK
2 passed; 0 skipped; 1 failed.
error: the following test command failed with exit code 1:
/Users/me/.cache/zig/o/91f9863b4e219205507fbe58005bc1c5/test --seed=0xebfccadb
`;

describe("zig test", () => {
  it("builds the module's tests with failure output and the error's location", () => {
    const r = results(zigParser(), FAILING_RUN);
    expect(r.roots.map((n) => n.name)).toEqual(["calc"]);
    expect(leaf(r, "calc", "adds two numbers")?.own).toBe("passed");
    expect(leaf(r, "calc", "printing helper")?.own).toBe("passed");
    expect(leaf(r, "calc", "printing helper")?.output).toEqual(["boom"]);

    const failed = leaf(r, "calc", "fails on purpose")!;
    expect(failed.own).toBe("failed");
    expect(failed.output[0]).toBe("expected 7, found 5");
    expect(failed.output).toContain("try std.testing.expectEqual(@as(u32, 7), add(2, 3));");
    expect(failed.location).toEqual({
      path: "/work/app/src/calc.zig",
      line: 12,
      col: 5,
      resolve: "path",
    });
    expect(r.summary).toEqual({ passed: 2, skipped: 0, failed: 1 });
    expect(r.counts()).toMatchObject({ passed: 2, failed: 1 });
  });

  it("parses a quiet passing run and a filtered single test", () => {
    const r = results(
      zigParser(),
      `1/3 tally.test.total adds the prices...OK
2/3 tally.test.total of nothing is zero...OK
3/3 tally.test.format pads the cents...OK
All 3 tests passed.
`,
    );
    expect(leaf(r, "tally", "total adds the prices")?.own).toBe("passed");
    expect(r.counts()).toMatchObject({ passed: 3, failed: 0 });

    const filtered = results(
      zigParser(),
      `1/1 calc.test.adds two numbers...OK
All 1 tests passed.
`,
    );
    expect(filtered.counts()).toMatchObject({ passed: 1 });
    // A filter matching nothing leaves no nodes but reports the counts.
    expect(results(zigParser(), "All 0 tests passed.\n").counts()).toMatchObject({ passed: 0 });
  });

  it("reports skips, and status printed after output without a newline", () => {
    const r = results(
      zigParser(),
      `1/2 calc.test.will skip...SKIP
2/2 calc.test.greets...helloOK
1 passed; 1 skipped; 0 failed.
`,
    );
    expect(leaf(r, "calc", "will skip")?.own).toBe("skipped");
    expect(leaf(r, "calc", "greets")?.own).toBe("passed");
    expect(leaf(r, "calc", "greets")?.output).toEqual(["hello"]);
    expect(r.summary).toEqual({ passed: 1, skipped: 1, failed: 0 });
  });

  it("does not take a printed line that ends like a status for the result", () => {
    // Output of Zig 0.17.1, paths shortened.
    const r = results(
      zigParser(),
      `1/6 main.test.ok line then fail...step one OK
FAIL (Boom)
/work/main.zig:3:57: 0x1041bb083 in test.ok line then fail (test)
test "ok line then fail" { print("step one OK\\n", .{}); return error.Boom; }
                                                        ^
2/6 main.test.ok line then more then fail...step one OK
step two
FAIL (Boom)
/work/main.zig:4:77: 0x1041bae77 in test.ok line then more then fail (test)
test "ok line then more then fail" { print("step one OK\\nstep two\\n", .{}); return error.Boom; }
                                                                            ^
3/6 main.test.fail line then ok...FAIL (Old)
OK
4/6 main.test.skip line then skip...SKIP
SKIP
5/6 main.test.ok in source...x
FAIL (Boom)
/work/main.zig:9:42: 0x1041ba643 in test.ok in source (test)
test "ok in source" { print("x\\n", .{}); return error.Boom; // OK
                                         ^
6/6 main.test.last...done OK
OK
2 passed; 1 skipped; 3 failed.
error: the following test command failed with exit code 1:
/work/.zig-cache/o/a0e7e8a44b332183494255e758c8e22a/test --seed=0x7fc40a5b
`,
    );
    const first = leaf(r, "main", "ok line then fail")!;
    expect(first.own).toBe("failed");
    expect(first.output[0]).toBe("step one OK");
    expect(first.location).toEqual({ path: "/work/main.zig", line: 3, col: 57, resolve: "path" });
    const second = leaf(r, "main", "ok line then more then fail")!;
    expect(second.own).toBe("failed");
    expect(second.output.slice(0, 2)).toEqual(["step one OK", "step two"]);
    expect(leaf(r, "main", "fail line then ok")).toMatchObject({ own: "passed", output: ["FAIL (Old)"] });
    expect(leaf(r, "main", "skip line then skip")).toMatchObject({ own: "skipped", output: ["SKIP"] });
    expect(leaf(r, "main", "ok in source")?.own).toBe("failed");
    expect(leaf(r, "main", "last")).toMatchObject({ own: "passed", output: ["done OK"] });
    expect(r.counts()).toMatchObject({ passed: 2, skipped: 1, failed: 3, running: 0 });
    expect(r.summary).toEqual({ passed: 2, skipped: 1, failed: 3 });
  });

  it("reads the status after the last of several printed lines", () => {
    const r = results(
      zigParser(),
      `1/3 main.test.passes...line one
line twoOK
2/3 main.test.fails...a
bFAIL (Boom)
/work/main.zig:8:53: 0x1041ba84f in test.fails (test)
    return error.Boom;
    ^
3/3 main.test.last...x OK
yOK
2 passed; 0 skipped; 1 failed.
`,
    );
    expect(leaf(r, "main", "passes")).toMatchObject({ own: "passed", output: ["line one", "line two"] });
    const failed = leaf(r, "main", "fails")!;
    expect(failed.own).toBe("failed");
    expect(failed.output).toEqual(["a", "b", "return error.Boom;", "^"]);
    expect(failed.location).toMatchObject({ path: "/work/main.zig", line: 8 });
    expect(leaf(r, "main", "last")).toMatchObject({ own: "passed", output: ["x OK", "y"] });
  });

  it("keeps the result of a test whose leak is reported after it", () => {
    const r = results(
      zigParser(),
      `1/2 main.test.leaks...hiOK
[SafeAllocator] (err): leaked [addr: 10a800010, len: 3 (0x3) align: 1] allocated at: 
/work/main.zig:11:57: 0x1041ba35b in test.leaks (test)
    const a = try std.testing.allocator.alloc(u8, 3); // SKIP
                                                        ^
???:?:?: 0x198e20f8f in start (/usr/lib/dyld)

2/2 main.test.last...OK
All 2 tests passed.
1 errors were logged.
1 tests leaked memory.
`,
    );
    const leaks = leaf(r, "main", "leaks")!;
    expect(leaks.own).toBe("passed");
    expect(leaks.output[0]).toBe("hi");
    expect(leaks.location).toBeUndefined();
    expect(leaf(r, "main", "last")).toMatchObject({ own: "passed", output: [] });
  });

  it("does not pass a test that panics after printing OK", () => {
    const r = results(
      zigParser(),
      `1/2 panic.test.a...OK
2/2 panic.test.panics after ok...step OK
thread 12068383 panic: bad
/work/panic.zig:3:61: 0x10444a15f in test.panics after ok (test)
    @panic("bad");
    ^
error: the following test command terminated with signal ABRT:
`,
    );
    expect(leaf(r, "panic", "a")?.own).toBe("passed");
    const panicked = leaf(r, "panic", "panics after ok")!;
    expect(panicked.own).toBe("running");
    expect(panicked.output.slice(0, 2)).toEqual(["step OK", "thread 12068383 panic: bad"]);
    r.finish(1);
    expect(panicked.own).toBe("skipped");
  });

  it("settles a run cut short: a printed OK is output, a failure stays", () => {
    const passed = results(zigParser(), "1/2 main.test.a...step OK");
    expect(leaf(passed, "main", "a")).toMatchObject({ own: "running", output: ["step OK"] });
    const failed = results(
      zigParser(),
      "1/2 main.test.a...FAIL (Boom)\n/work/main.zig:3:5: 0x1041bb083 in test.a (test)",
    );
    expect(leaf(failed, "main", "a")).toMatchObject({ own: "failed", location: { line: 3 } });
  });

  it("keeps a traced failure when stdout or a C source line ending in OK comes after it", () => {
    const late = results(
      zigParser(),
      `1/1 main.test.a...FAIL (Boom)
/work/main.zig:3:5: 0x1041bb083 in test.a (test)
    return error.Boom;
    ^
step OK
0 passed; 0 skipped; 1 failed.
`,
    );
    expect(leaf(late, "main", "a")).toMatchObject({ own: "failed", location: { line: 3 } });
    const c = results(
      zigParser(),
      `1/1 main.test.a...FAIL (Boom)
[SafeAllocator] (err): leaked [addr: 10a800010, len: 3 (0x3) align: 1] allocated at: 
/work/lib.c:12:5: 0x1041bb083 in cb (lib.c)
    return alloc(n); // OK
    ^
/work/main.zig:11:57: 0x1041ba35b in test.a (test)
    call();
    ^
0 passed; 0 skipped; 1 failed.
`,
    );
    expect(leaf(c, "main", "a")?.own).toBe("failed");
    // The allocation is not where the test failed.
    expect(leaf(c, "main", "a")?.location).toBeUndefined();
  });

  it("links a failure that follows a leak message the test logged itself", () => {
    const r = results(
      zigParser(),
      `1/1 main.test.a...step OK
[pool] (err): leaked 3 items
FAIL (Boom)
/work/main.zig:3:5: 0x1041bb083 in test.a (test)
    return error.Boom;
    ^
0 passed; 0 skipped; 1 failed.
`,
    );
    expect(leaf(r, "main", "a")).toMatchObject({ own: "failed", location: { line: 3 } });
  });

  it("does not take printed counts for the end of the run", () => {
    const r = results(
      zigParser(),
      `1/2 main.test.a...case OK
1 passed; 0 skipped; 0 failed.
FAIL (Boom)
2/2 main.test.b...case OK
All 1 tests passed.
FAIL (Boom)
0 passed; 0 skipped; 2 failed.
`,
    );
    expect(leaf(r, "main", "a")?.own).toBe("failed");
    expect(leaf(r, "main", "b")?.own).toBe("failed");
    expect(r.summary).toEqual({ passed: 0, skipped: 0, failed: 2 });
  });

  it("gives no result to a crashed test when another binary or the build summary follows", () => {
    const r = results(
      zigParser(),
      `1/2 a.test.x...step OK
thread 1 panic: bad
1/1 b.test.y...step OK
thread 1 panic: bad
Build Summary: 1/3 steps succeeded (1 failed); 4/5 tests passed (1 failed)
`,
    );
    expect(leaf(r, "a", "x")?.own).toBe("running");
    expect(leaf(r, "b", "y")?.own).toBe("running");
    expect(r.summary).toEqual({ passed: 4, failed: 1 });
  });

  it("does not fail a stopped test that printed a line ending in FAIL", () => {
    const r = results(zigParser(), "1/1 main.test.a...expected FAIL (Old)\nwaiting for server");
    expect(leaf(r, "main", "a")).toMatchObject({
      own: "running",
      output: ["expected FAIL (Old)", "waiting for server"],
    });
  });

  it("parses zig build test failure blocks (the build runner's captured output)", () => {
    const r = results(
      zigParser(),
      `test
+- run test 2 pass, 1 fail (3 total)
error: 'tally.test.total of nothing is zero' failed:
       expected 1, found 0
       /Users/me/.zvm/0.16.0/lib/std/testing.zig:94:17: 0x102d48893 in expectEqualInner__func_1083 (test)
                       return error.TestExpectedEqual;
                       ^
       /Users/me/.zvm/0.16.0/lib/std/testing.zig:58:5: 0x102d48937 in expectEqual (test)
           return expectEqualInner(T, expected, actual);
           ^
       /work/app/src/tally.zig:22:5: 0x102d48977 in test.total of nothing is zero (test)
           try std.testing.expectEqual(@as(u32, 1), total(&.{}));
           ^
failed command: ./.zig-cache/o/b84ba4b8338e114a2e03f2758f6ca155/test --cache-dir=./.zig-cache --seed=0x7689fac0 --listen=-

Build Summary: 1/3 steps succeeded (1 failed); 2/3 tests passed (1 failed)
test transitive failure
+- run test 2 pass, 1 fail (3 total)
   +- compile test debug native success 790ms MaxRSS:249M
`,
    );
    // The build runner reports passing tests only as counts; failures get nodes.
    const failed = leaf(r, "tally", "total of nothing is zero")!;
    expect(failed.own).toBe("failed");
    expect(failed.output[0]).toBe("expected 1, found 0");
    expect(failed.output).toContain("try std.testing.expectEqual(@as(u32, 1), total(&.{}));");
    expect(failed.location).toEqual({ path: "/work/app/src/tally.zig", line: 22, col: 5, resolve: "path" });
    expect(r.counts()).toMatchObject({ passed: 2, failed: 1 });
  });

  it("parses a passing zig build test --summary all (counts only, no nodes)", () => {
    const r = results(
      zigParser(),
      `Build Summary: 3/3 steps succeeded; 3/3 tests passed
test success
+- run test 3 pass (3 total) 2ms MaxRSS:2M
   +- compile test Debug native cached 36ms MaxRSS:32M
`,
    );
    expect(r.roots).toEqual([]);
    expect(r.counts()).toMatchObject({ passed: 3, failed: 0 });
  });

  it("a failure block left open at the end of the output still gets its location", () => {
    const r = results(
      zigParser(),
      `error: 'calc.test.breaks' failed:
       /work/app/src/calc.zig:4:5: 0x102 in test.breaks (test)
`,
    );
    const failed = leaf(r, "calc", "breaks")!;
    expect(failed.own).toBe("failed");
    expect(failed.location).toEqual({ path: "/work/app/src/calc.zig", line: 4, col: 5, resolve: "path" });
  });
});

describe("zig framework selection", () => {
  const test = (args: string[]) => ({ kind: "zig", command: "zig", args }) as const;

  it("selects the zig parser for zig test configurations", () => {
    expect(frameworkFor(test(["build", "test"]))).toBe("zig");
    expect(frameworkFor(test(["test", "src/calc.zig", "--test-filter", "adds"]))).toBe("zig");
    const parser = createTestParser(test(["test", "calc.zig"]));
    const events = parseAll(parser, "1/1 calc.test.adds two numbers...OK\nAll 1 tests passed.\n");
    expect(events).toEqual([
      { type: "start", path: ["calc", "adds two numbers"] },
      { type: "result", path: ["calc", "adds two numbers"], status: "passed" },
    ]);
  });

  it("adds --summary all to zig build test runs so passing runs report counts", () => {
    expect(withTestReporting(test(["build", "test"]))).toMatchObject({ args: ["build", "test", "--summary", "all"] });
    expect(withTestReporting(test(["build", "test", "--summary", "none"]))).toMatchObject({
      args: ["build", "test", "--summary", "none"],
    });
    // A standalone `zig test` always prints per-test lines.
    expect(withTestReporting(test(["test", "calc.zig"]))).toMatchObject({ args: ["test", "calc.zig"] });
  });
});
