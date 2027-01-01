import { afterEach, describe, expect, it, vi } from "vitest";
import { TestResults } from "./results";
import { clearTestStates, onTestStatesChanged, recordTestStates, testState, testStatesVersion } from "./states";

function run(events: Parameters<TestResults["apply"]>[0]) {
  const r = new TestResults();
  r.apply(events);
  r.finish(0);
  recordTestStates(r);
}

describe("test states for the run gutter", () => {
  afterEach(() => clearTestStates());

  it("matches Rust tests by module path under any crate suite", () => {
    run([
      { type: "result", path: ["src/lib.rs", "tests", "adds"], status: "passed" },
      { type: "result", path: ["src/lib.rs", "tests", "subs"], status: "failed" },
    ]);
    expect(testState({ path: ["tests", "adds"] })).toBe("passed");
    expect(testState({ path: ["tests", "subs"] })).toBe("failed");
    // The suite (`mod tests`) failed because one of its tests did.
    expect(testState({ path: ["tests"] })).toBe("failed");
    expect(testState({ path: ["tests", "other"] })).toBeNull();
  });

  it("matches JVM results named by qualified class and `method()`", () => {
    run([
      { type: "result", path: ["com.acme.OrderTest", "lists()"], status: "passed" },
      { type: "result", path: ["com.acme.OrderTest", "creates()"], status: "failed" },
    ]);
    expect(testState({ path: ["OrderTest", "lists"] })).toBe("passed");
    expect(testState({ path: ["OrderTest", "creates"] })).toBe("failed");
    expect(testState({ path: ["OrderTest"] })).toBe("failed");
  });

  it("keeps the parentheses of JVM test names, but not a JUnit 4 parameter set", () => {
    run([
      { type: "result", path: ["com.acme.ParserTest", "parse (valid input)"], status: "passed" },
      { type: "result", path: ["com.acme.ParserTest", "parse (empty input)"], status: "failed" },
      { type: "result", path: ["com.acme.AddTest", "adds[1 plus 2]"], status: "passed" },
      { type: "result", path: ["com.acme.AddTest", "adds[2 plus 2]"], status: "failed" },
    ]);
    expect(testState({ path: ["ParserTest", "parse (valid input)"], jvm: true })).toBe("passed");
    expect(testState({ path: ["ParserTest", "parse (empty input)"], jvm: true })).toBe("failed");
    expect(testState({ path: ["AddTest", "adds"], jvm: true })).toBe("failed");
  });

  it("checks the file for results rooted at it, and any parameter failing fails the test", () => {
    run([
      { type: "result", path: ["tests/test_math.py", "test_add[1]"], status: "passed" },
      { type: "result", path: ["tests/test_math.py", "test_add[2]"], status: "failed" },
      { type: "result", path: ["src/math.test.ts", "math", "adds"], status: "passed" },
    ]);
    expect(testState({ path: ["test_add"], file: "/work/app/tests/test_math.py" })).toBe("failed");
    expect(testState({ path: ["test_add"], file: "/work/app/other/test_math2.py" })).toBeNull();
    expect(testState({ path: ["math", "adds"], file: "/work/app/src/math.test.ts" })).toBe("passed");
  });

  it("matches unittest results rooted at the dotted module of the file", () => {
    run([
      { type: "result", path: ["polls.tests", "QuestionTests", "test_recent"], status: "failed" },
      { type: "result", path: ["polls.tests.test_views", "ViewTests", "test_ok"], status: "passed" },
      { type: "result", path: ["città.tests", "QTests", "test_a"], status: "passed" },
    ]);
    expect(testState({ path: ["QuestionTests", "test_recent"], file: "/work/app/polls/tests.py" })).toBe("failed");
    expect(testState({ path: ["QuestionTests"], file: "/work/app/polls/tests/__init__.py" })).toBe("failed");
    expect(testState({ path: ["QuestionTests", "test_recent"], file: "/work/app/blog/tests.py" })).toBeNull();
    expect(testState({ path: ["ViewTests", "test_ok"], file: "/work/app/polls/tests/test_views.py" })).toBe("passed");
    expect(testState({ path: ["QTests", "test_a"], file: "/work/app/città/tests.py" })).toBe("passed");
  });

  it("matches Zig results rooted at the module stem of the file", () => {
    run([
      { type: "result", path: ["tally", "adds"], status: "passed" },
      { type: "result", path: ["tally", "subs"], status: "failed" },
      { type: "result", path: ["other", "adds"], status: "failed" },
    ]);
    expect(testState({ path: ["adds"], file: "src/tally.zig" })).toBe("passed");
    expect(testState({ path: ["subs"], file: "/work/app/src/tally.zig" })).toBe("failed");
    // Same-named tests of another module don't bleed over.
    expect(testState({ path: ["adds"], file: "src/other.zig" })).toBe("failed");
    expect(testState({ path: ["adds"], file: "src/tally/main.zig" })).toBeNull();
  });

  it("tells apart titles that differ in their parentheses, brackets or text before a dot", () => {
    run([
      { type: "result", path: ["src/a.test.ts", "parse (a)"], status: "failed" },
      { type: "result", path: ["src/a.test.ts", "parse (b)"], status: "passed" },
      { type: "result", path: ["src/a.test.ts", "at [0]"], status: "failed" },
      { type: "result", path: ["src/a.test.ts", "at [1]"], status: "passed" },
      { type: "result", path: ["src/a.test.ts", "reads config.json"], status: "failed" },
      { type: "result", path: ["src/a.test.ts", "json"], status: "passed" },
      { type: "result", path: ["src/a.test.ts", "Cart (guest)", "adds"], status: "failed" },
      { type: "result", path: ["src/a.test.ts", "Cart (user)", "adds"], status: "passed" },
    ]);
    const state = (...path: string[]) => testState({ path, file: "/work/app/src/a.test.ts", titles: true });
    expect(state("parse (a)")).toBe("failed");
    expect(state("parse (b)")).toBe("passed");
    expect(state("parse")).toBeNull();
    expect(state("at [0]")).toBe("failed");
    expect(state("at [1]")).toBe("passed");
    expect(state("reads config.json")).toBe("failed");
    expect(state("json")).toBe("passed");
    expect(state("Cart (guest)")).toBe("failed");
    expect(state("Cart (user)")).toBe("passed");
    expect(state("Cart (user)", "adds")).toBe("passed");
  });

  it("matches a title filled in from a table or a template to every test it names", () => {
    run([
      { type: "result", path: ["src/a.test.ts", "adds (1, 2)"], status: "passed" },
      { type: "result", path: ["src/a.test.ts", "adds (2, 2)"], status: "failed" },
      { type: "result", path: ["src/a.test.ts", "subs [1]"], status: "passed" },
    ]);
    const state = (title: string) => testState({ path: [title], file: "/work/app/src/a.test.ts", titles: true });
    expect(state("adds (%i, %i)")).toBe("failed");
    expect(state("adds ($a, $b.c)")).toBe("failed");
    expect(state("adds (${a}, ${b})")).toBe("failed");
    expect(state("subs [%#]")).toBe("passed");
    expect(state("adds (n)")).toBeNull();
  });

  it("tells apart titles with a dollar or percent sign that is no placeholder", () => {
    run([
      { type: "result", path: ["src/a.test.ts", "refunds $5 (card)"], status: "failed" },
      { type: "result", path: ["src/a.test.ts", "refunds $5 (cash)"], status: "passed" },
    ]);
    const query = { path: ["refunds $5 (cash)"], file: "/work/app/src/a.test.ts", titles: true };
    expect(testState(query)).toBe("passed");
  });

  it("matches a title with what the reporter printed after it, or took for a duration", () => {
    run([
      { type: "result", path: ["src/a.test.ts", "flaky (slow) (retry x2)"], status: "passed" },
      { type: "result", path: ["src/a.test.ts", "again (b) 2ms (repeat x3)"], status: "failed" },
      { type: "result", path: ["src/a.test.ts", "cart (2)", "adds"], status: "passed" },
      { type: "result", path: ["src/a.test.ts", "waits"], status: "passed" },
      { type: "result", path: ["src/a.test.ts", "case (1)"], status: "failed" },
    ]);
    const state = (...path: string[]) => testState({ path, file: "/work/app/src/a.test.ts", titles: true });
    expect(state("flaky (slow)")).toBe("passed");
    expect(state("again (b)")).toBe("failed");
    expect(state("again (a)")).toBeNull();
    expect(state("cart")).toBe("passed");
    expect(state("waits (500 ms)")).toBe("passed");
    expect(state("case (%$)")).toBe("failed");
    expect(state("case ($#)")).toBe("failed");
  });

  it("matches a name CTest qualified, unless the test has a result of its own", () => {
    run([
      { type: "result", path: ["unit.sizes (big)"], status: "failed" },
      { type: "result", path: ["sorts [asan]"], status: "failed" },
    ]);
    expect(testState({ path: ["sizes (big)"], titles: true })).toBe("failed");
    expect(testState({ path: ["sorts"], titles: true })).toBe("failed");
    expect(testState({ path: ["sorts [tsan]"], titles: true })).toBeNull();
    run([
      { type: "result", path: ["unit.finds [asan]"], status: "failed" },
      { type: "result", path: ["adds [1] [asan]"], status: "failed" },
      { type: "result", path: ["adds [2] [asan]"], status: "passed" },
    ]);
    expect(testState({ path: ["finds"], titles: true })).toBe("failed");
    expect(testState({ path: ["adds [1]"], titles: true })).toBe("failed");
    expect(testState({ path: ["adds [2]"], titles: true })).toBe("passed");
    // A pass of the executable run directly doesn't hide CTest's failure.
    run([{ type: "result", path: ["sizes (big)"], status: "passed" }]);
    expect(testState({ path: ["sizes (big)"], titles: true })).toBe("failed");
    run([{ type: "result", path: ["sorts"], status: "passed" }]);
    expect(testState({ path: ["sorts"], titles: true })).toBe("passed");
  });

  it("newer runs win and listeners hear about changes", () => {
    const listener = vi.fn();
    const off = onTestStatesChanged(listener);
    run([{ type: "result", path: ["pkg", "TestA"], status: "failed" }]);
    run([{ type: "result", path: ["pkg", "TestA"], status: "passed" }]);
    expect(testState({ path: ["TestA"] })).toBe("passed");
    expect(listener).toHaveBeenCalledTimes(2);
    // Unchanged results don't redraw the gutters.
    run([{ type: "result", path: ["pkg", "TestA"], status: "passed" }]);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });

  it("reuses a query's result until a new run records states", () => {
    const query = { path: ["tests", "adds"] };
    expect(testState(query)).toBeNull();
    run([{ type: "result", path: ["src/lib.rs", "tests", "adds"], status: "passed" }]);
    expect(testState(query)).toBe("passed");
    expect(testState(query)).toBe("passed");
    run([{ type: "result", path: ["src/lib.rs", "tests", "adds"], status: "failed" }]);
    expect(testState(query)).toBe("failed");
  });

  it("sees an entry advanced by a run that leaves every state and the version unchanged", () => {
    run([
      { type: "result", path: ["SuiteA", "test_0001"], status: "passed" },
      { type: "result", path: ["SuiteB", "test_0002"], status: "failed" },
    ]);
    const query = { path: ["x"], spec: { names: /#test_000[12]/ } };
    expect(testState(query)).toBe("failed");
    const version = testStatesVersion();
    run([{ type: "result", path: ["SuiteA", "test_0001"], status: "passed" }]);
    expect(testStatesVersion()).toBe(version);
    expect(testState(query)).toBe("passed");
  });

  it("forgets cached results when the test states are cleared", () => {
    run([{ type: "result", path: ["src/lib.rs", "tests", "adds"], status: "passed" }]);
    const query = { path: ["tests", "adds"] };
    expect(testState(query)).toBe("passed");
    clearTestStates();
    expect(testState(query)).toBeNull();
  });

  it("does not cache a query whose regex keeps state", () => {
    run([{ type: "result", path: ["HostTest", "test_0001"], status: "passed" }]);
    const query = { path: ["x"], spec: { names: /HostTest#test_0001/g } };
    expect(testState(query)).toBe("passed");
    expect(testState(query)).toBeNull();
  });
});
