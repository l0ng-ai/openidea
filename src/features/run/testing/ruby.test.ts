import { describe, expect, it } from "vitest";
import { parseAll, withTestReporting, frameworkFor } from "./index";
import { TestResults, nodeStatus } from "./results";
import { RubyTestOutput, rubyParser } from "./ruby";

// Captured from `ruby -Ilib test/mixed_test.rb -v --seed 1` (Minitest 6.0.6).
const MINITEST = `Run options: -v --seed 1

# Running:

MixedTest#test_pass = 0.00 s = .
MixedTest#test_fail = 0.00 s = F
MixedTest#test_skip = 0.00 s = S
MixedTest#test_error = 0.00 s = E
MixedTest#test_prints = hello from test
0.00 s = .
Spec style#test_0001_works = 0.00 s = .
Outer::InnerTest#test_nested = 0.00 s = .

Finished in 0.000893s, 7838.7459 runs/s, 5599.1042 assertions/s.

  1) Failure:
MixedTest#test_fail [test/mixed_test.rb:5]:
Expected: 4
  Actual: 3

  2) Skipped:
MixedTest#test_skip [test/mixed_test.rb:7]:
later

  3) Error:
MixedTest#test_error:
RuntimeError: boom
    test/mixed_test.rb:6:in 'MixedTest#test_error'

7 runs, 5 assertions, 1 failures, 1 errors, 1 skips`;

describe("Minitest parser", () => {
  const events = parseAll(rubyParser(), MINITEST);
  const results = new TestResults();
  results.apply(events);

  it("reports every test under its class, with its status", () => {
    const status = (cls: string, name: string) => nodeStatus(results.get([cls, name].join("\u0000"))!);
    expect(results.roots.map((r) => r.name).sort()).toEqual(["MixedTest", "Outer::InnerTest", "Spec style"]);
    expect(status("MixedTest", "test_pass")).toBe("passed");
    expect(status("MixedTest", "test_fail")).toBe("failed");
    expect(status("MixedTest", "test_error")).toBe("failed");
    expect(status("MixedTest", "test_skip")).toBe("skipped");
    expect(status("MixedTest", "test_prints")).toBe("passed");
    expect(status("Spec style", "test_0001_works")).toBe("passed");
    expect(status("Outer::InnerTest", "test_nested")).toBe("passed");
  });

  it("keeps a test's own output with it, and the result printed after it", () => {
    expect(events).toContainEqual({ type: "output", path: ["MixedTest", "test_prints"], line: "hello from test" });
    expect(events.filter((e) => e.type === "result" && e.path[1] === "test_prints")).toHaveLength(1);
  });

  it("attaches the failure text and locates it", () => {
    const out = events
      .filter((e) => e.type === "output" && e.path[1] === "test_fail")
      .map((e) => (e as { line: string }).line);
    expect(out).toEqual(expect.arrayContaining(["Expected: 4", "  Actual: 3"]));
    expect(events).toContainEqual({
      type: "location",
      path: ["MixedTest", "test_fail"],
      location: { path: "test/mixed_test.rb", line: 5, resolve: "path" },
    });
    // An error has no location in its header: the first frame gives it.
    expect(events).toContainEqual({
      type: "location",
      path: ["MixedTest", "test_error"],
      location: { path: "test/mixed_test.rb", line: 6, resolve: "path" },
    });
  });

  it("locates every test by class and name, once, for jumping to its source", () => {
    const located = events.filter((e) => e.type === "location" && e.location.resolve === "rubyTest");
    expect(located).toHaveLength(7);
    expect(located).toContainEqual({
      type: "location",
      path: ["MixedTest", "test_pass"],
      location: { path: "test_pass", className: "MixedTest", resolve: "rubyTest" },
    });
    // The first location wins in the tree: passing tests have no other.
    expect(results.get(["MixedTest", "test_pass"].join("\u0000"))!.location?.resolve).toBe("rubyTest");
  });

  it("summarises the run", () => {
    expect(events.at(-1)).toEqual({ type: "summary", passed: 4, failed: 2, skipped: 1, durationMs: 0.893 });
  });
});

// Trimmed from `ruby spec_test.rb -v --seed 1` (Minitest 5.25.5): a run without the IDE's reporter.
const SPECS = `Run options: -v --seed 1

# Running:

Thing#test_0003_raises on: x = 0.00 s = E
Thing#test_0004_is skipped = 0.00 s = S
Thing#test_0005_prints first = hello = there
0.00 s = .
Thing#test_0010_calls #test_x = 0.00 s = .
Thing#test_0002_fails [a] = b = 0.00 s = F
Thing#test_0001_does a thing = 0.00 s = .
Thing#test_0008_a = b = 0.00 s = .
Thing#test_0011_спека ok = 0.00 s = .
Thing#test_0006_logs a call = 
calling Foo#test_connection with x = 5
Foo#test_a b = 1
0.00 s = .
Thing::#test_connection#test_0001_opens it = 0.00 s = .
Thing::#save#test_0001_keeps the order = 0.00 s = .
Thing::#save#test_0002_fails = 0.00 s = F
PlainTest#test_two words = 0.00 s = .
PlainTest#test_: Stack should be empty.  = 0.00 s = .
PlainTest#test_plain = 0.00 s = .

Finished in 0.000843s, 21352.3128 runs/s, 3558.7188 assertions/s.

  1) Error:
Thing#test_0003_raises on: x:
RuntimeError: boom
    spec_test.rb:5:in \`block (2 levels) in <main>'

  2) Skipped:
Thing#test_0004_is skipped [spec_test.rb:6]:
later

  3) Failure:
Thing#test_0002_fails [a] = b [spec_test.rb:4]:
Expected: 2
  Actual: 1

  4) Failure:
Thing::#save#test_0002_fails [spec_test.rb:16]:
msg

15 runs, 3 assertions, 2 failures, 1 errors, 1 skips`;

describe("Minitest descriptions with spaces and punctuation", () => {
  const events = parseAll(rubyParser(), SPECS);
  const results = new TestResults();
  results.apply(events);
  const node = (cls: string, name: string) => results.get([cls, name].join("\u0000"));

  it("puts every test under its class, under its whole name", () => {
    const tree = Object.fromEntries(
      results.roots.map((r) => [r.name, r.children.map((c) => `${c.name}: ${nodeStatus(c)}`).sort()]),
    );
    expect(tree).toEqual({
      Thing: [
        "test_0001_does a thing: passed",
        "test_0002_fails [a] = b: failed",
        "test_0003_raises on: x: failed",
        "test_0004_is skipped: skipped",
        "test_0005_prints first: passed",
        "test_0006_logs a call: passed",
        "test_0008_a = b: passed",
        "test_0010_calls #test_x: passed",
        "test_0011_спека ok: passed",
      ],
      "Thing::#test_connection": ["test_0001_opens it: passed"],
      "Thing::#save": ["test_0001_keeps the order: passed", "test_0002_fails: failed"],
      PlainTest: ["test_: Stack should be empty. : passed", "test_plain: passed", "test_two words: passed"],
    });
  });

  it("keeps what a test prints with it, even when it looks like a test", () => {
    expect(node("Thing", "test_0005_prints first")!.output).toEqual(["hello = there"]);
    expect(node("Thing", "test_0006_logs a call")!.output).toEqual([
      "calling Foo#test_connection with x = 5",
      "Foo#test_a b = 1",
    ]);
  });

  it("attaches the failure text and locates it", () => {
    const failed = node("Thing", "test_0002_fails [a] = b")!;
    expect(failed.output).toEqual(expect.arrayContaining(["Expected: 2", "  Actual: 1"]));
    const located = (path: string[], line: number) =>
      expect(events).toContainEqual({
        type: "location",
        path,
        location: { path: "spec_test.rb", line, resolve: "path" },
      });
    located(["Thing", "test_0002_fails [a] = b"], 4);
    located(["Thing", "test_0003_raises on: x"], 5);
    located(["Thing::#save", "test_0002_fails"], 16);
  });

  const statuses = (text: string) => {
    const tree = new TestResults();
    tree.apply(parseAll(rubyParser(), text));
    return tree.roots.flatMap((r) => r.children.map((c) => [r.name, c.name, nodeStatus(c), c.output]));
  };

  it("ends a name where the test's own output starts", () => {
    expect(statuses("A#test_a = calling Bar#test_0001_x = 5\n0.00 s = .")).toEqual([
      ["A", "test_a", "passed", ["calling Bar#test_0001_x = 5"]],
    ]);
    expect(statuses("A#test_0001_ = a = b\n0.00 s = .")).toEqual([["A", "test_0001_", "passed", ["a = b"]]]);
    expect(statuses("A#test_a = x = 0.00 s = .")).toEqual([["A", "test_a", "passed", ["x = "]]]);
  });

  it("tells brackets in a name or a path from the place of a failure", () => {
    const section = (result: string, header: string) =>
      parseAll(rubyParser(), `${result}\n\nFinished in 0.1s\n\n  1) Failure:\n${header}\nmsg`).filter(
        (e) => e.type === "output" || (e.type === "location" && e.location.resolve === "path"),
      );
    const bracketedPath = "T#test_x [test/cases [old]/a_test.rb:5]:";
    expect(section("T#test_x = 0.00 s = F", bracketedPath)).toEqual([
      { type: "output", path: ["T", "test_x"], line: bracketedPath },
      {
        type: "location",
        path: ["T", "test_x"],
        location: { path: "test/cases [old]/a_test.rb", line: 5, resolve: "path" },
      },
      { type: "output", path: ["T", "test_x"], line: "msg" },
    ]);
    // An error has no place in its header.
    const time = ["T", "test_0001_parses [10:30]"];
    expect(section("T#test_0001_parses [10:30] = 0.00 s = E", "T#test_0001_parses [10:30]:")).toEqual([
      { type: "output", path: time, line: "T#test_0001_parses [10:30]:" },
      { type: "output", path: time, line: "msg" },
    ]);
  });

  it("gives a failure to the test that failed when the header says more than its name", () => {
    const failed = (result: string, header: string) =>
      statuses(`${result}\n\nFinished in 0.1s\n\n  1) Failure:\n${header}\nmsg`);
    expect(failed("T#test_0008_a = b = out\n0.00 s = F", "T#test_0008_a = b [a_test.rb:4]:")).toEqual([
      ["T", "test_0008_a", "failed", ["b = out", "T#test_0008_a = b [a_test.rb:4]:", "msg"]],
    ]);
    // A failure without a backtrace.
    expect(failed("T#test_x = 0.00 s = F", "T#test_x [unknown:-1]:")).toEqual([
      ["T", "test_x", "failed", ["T#test_x [unknown:-1]:", "msg"]],
    ]);
  });

  it("does not take other lines with a time for a test", () => {
    for (const line of ["total = 0.10 s = .", "a # b = 0.10 s = .", "#test_x = 0.10 s = ."])
      expect(parseAll(rubyParser(), line)).toEqual([]);
  });
});

// Captured from `ruby print_test.rb -v --seed 1` (Minitest 5.11.3 and 5.25.4 print the same).
const PRINTS = `Spec#test_0001_prints a = b = abc0.00 s = .
Spec#test_0002_prints a word = abc0.00 s = .
PrintTest#test_a_plain = 0.00 s = .
PrintTest#test_b_print = abc0.00 s = .
PrintTest#test_d_lines = one
two0.00 s = .
PrintTest#test_e_fail = bad 0.00 s = F
PrintTest#test_f_error = x = 0.00 s = E
PrintTest#test_g_skip = s0.00 s = S
PrintTest#test_i_version = v1.0.00 s = .
PrintTest#test_k_puts_nl = a

0.00 s = .

Finished in 0.000677s, 20679.4672 runs/s, 17725.2576 assertions/s.

  1) Failure:
PrintTest#test_e_fail [print_test.rb:8]:
Expected: 1
  Actual: 2`;

describe("Minitest tests that print without a newline", () => {
  const run = (text: string) => {
    const tree = new TestResults();
    tree.apply(parseAll(rubyParser(), text));
    return tree.roots.flatMap((r) => r.children.map((c) => [c.name, nodeStatus(c), c.output]));
  };

  it("reads the result after the output, and keeps the output", () => {
    expect(run(PRINTS)).toEqual([
      ["test_0001_prints a", "passed", ["b = abc"]],
      ["test_0002_prints a word", "passed", ["abc"]],
      ["test_a_plain", "passed", []],
      ["test_b_print", "passed", ["abc"]],
      ["test_d_lines", "passed", ["one", "two"]],
      ["test_e_fail", "failed", ["bad ", "PrintTest#test_e_fail [print_test.rb:8]:", "Expected: 1", "  Actual: 2"]],
      ["test_f_error", "failed", ["x = "]],
      ["test_g_skip", "skipped", ["s"]],
      ["test_i_version", "passed", ["v1."]],
      ["test_k_puts_nl", "passed", ["a", ""]],
    ]);
  });

  it("reads the time without the text before it", () => {
    const durations = (text: string) =>
      parseAll(rubyParser(), text).flatMap((e) => (e.type === "result" ? [e.durationMs] : []));
    expect(durations("A#test_a = v1.0.25 s = .")).toEqual([250]);
    expect(durations("A#test_a = ...12.34 s = .")).toEqual([12340]);
  });

  it("does not end a test at a line that only resembles a result", () => {
    for (const line of ["took 0.10 s", "0.10 s = ok", "0.10 s = . done"])
      expect(run(`A#test_a = ${line}\n${line}`)).toEqual([["test_a", "running", [line, line]]]);
  });

  it("takes the last result when the test prints a line that ends like one", () => {
    expect(run("A#test_a = took 0.10 s = .\nmore\n0.00 s = F\nA#test_b = 0.00 s = .")).toEqual([
      ["test_a", "failed", ["took ", "more"]],
      ["test_b", "passed", []],
    ]);
  });

  it("reads a long line of digits", () => {
    const digits = "7".repeat(200_000);
    expect(run(`A#test_a = ${digits}\n0.00 s = .`)).toEqual([["test_a", "passed", [digits]]]);
  });

  it("gives a result to the test its line starts with", () => {
    expect(run("A#test_a = \nA#test_b = abc0.00 s = F")).toEqual([
      ["test_a", "running", []],
      ["test_b", "failed", ["abc"]],
    ]);
  });
});

describe("Ruby test reporting", () => {
  const cfg = (kind: string, command: string, args: string[]) => ({ kind, command, args });

  it("asks Minitest for one line per test", () => {
    expect(withTestReporting(cfg("ruby", "ruby", ["-Ilib", "test/a_test.rb"])).args).toEqual([
      "-Ilib",
      "test/a_test.rb",
      "-v",
    ]);
    expect(withTestReporting(cfg("rake", "bundle", ["exec", "rake", "test"])).args).toEqual([
      "exec",
      "rake",
      "test",
      "TESTOPTS=-v",
    ]);
    expect(withTestReporting(cfg("ruby", "ruby", ["a_test.rb", "-v"])).args).toEqual(["a_test.rb", "-v"]);
    expect(withTestReporting(cfg("rake", "rake", ["test", "TESTOPTS=--seed 1"])).args).toEqual([
      "test",
      "TESTOPTS=--seed 1 -v",
    ]);
    expect(withTestReporting(cfg("rake", "rake", ["test", "TESTOPTS=--name=Foo#test_a"])).args).toEqual([
      "test",
      "TESTOPTS=--name=Foo#test_a -v",
    ]);
    // RSpec reports through the IDE's reporter: untouched.
    expect(withTestReporting(cfg("rspec", "rspec", ["spec"])).args).toEqual(["spec"]);
  });

  it("is the framework of Ruby configurations", () => {
    expect(frameworkFor(cfg("ruby", "ruby", []))).toBe("ruby");
    expect(frameworkFor(cfg("rake", "bundle", ["exec", "rake", "test"]))).toBe("ruby");
  });
});

// Captured from a run with the IDE's reporter (Minitest 6.0.6): records end with their own newline, so the
// progress dots stay on one line once they are taken out.
const M = "@@OPENIDEA@@";
const F = "/p/test/mixed_test.rb";
const REPORTER_STREAM = [
  "# Running:",
  "",
  `${M}{"t":"start","c":"MixedTest","n":"test_pass","f":"${F}","l":4}`,
  `.${M}{"t":"result","c":"MixedTest","n":"test_pass","s":"passed","d":0.000063,"f":"${F}","l":4,"m":""}`,
  `${M}{"t":"start","c":"MixedTest","n":"test_fail","f":"${F}","l":5}`,
  `F${M}{"t":"result","c":"MixedTest","n":"test_fail","s":"failed","d":0.000054,"f":"${F}","l":5,"m":"Expected: 4\\n  Actual: 3"}`,
  `${M}{"t":"start","c":"MixedTest","n":"test_prints","f":"${F}","l":8}`,
  "hello from test",
  `.${M}{"t":"result","c":"MixedTest","n":"test_prints","s":"passed","d":0.000007,"f":"${F}","l":8,"m":""}`,
  `${M}{"t":"start","c":"MixedTest","n":"test_skip","f":"${F}","l":7}`,
  `S${M}{"t":"result","c":"MixedTest","n":"test_skip","s":"skipped","d":0.000006,"f":"${F}","l":7,"m":"later"}`,
  "",
  `${M}{"t":"summary","runs":4,"failures":1,"errors":0,"skips":1,"d":0.0011}`,
  "Finished in 0.001124s",
  "",
].join("\n");

describe("the IDE's Minitest reporter", () => {
  const collect = (chunks: string[]) => {
    const lines: string[] = [];
    const out = new RubyTestOutput((line) => lines.push(line));
    const text = [...chunks.flatMap((c) => out.feed(c)), ...out.end()].map((c) => c.text).join("");
    return { text, records: lines.filter((l) => l.includes(M)), lines };
  };

  it("takes the records out of the console, exactly as Minitest prints them without it", () => {
    const { text, records } = collect([REPORTER_STREAM]);
    expect(text).toBe("# Running:\n\n.Fhello from test\n.S\nFinished in 0.001124s\n");
    expect(records).toHaveLength(9);
    expect(records.every((r) => r.includes(M))).toBe(true);
  });

  it("is the same however the output is cut into chunks", () => {
    const whole = collect([REPORTER_STREAM]);
    const chars = collect(REPORTER_STREAM.split(""));
    const odd = collect(REPORTER_STREAM.match(/[\s\S]{1,7}/g)!);
    expect(chars).toEqual(whole);
    expect(odd).toEqual(whole);
  });

  it("drops a record cut off by the end of the process, not the text before it", () => {
    expect(collect([`abc${M}{"t":"sta`]).text).toBe("abc");
    expect(collect(["no marker @@OPEN"]).text).toBe("no marker @@OPEN\n");
  });

  describe("results", () => {
    const parser = rubyParser();
    const results = new TestResults();
    for (const l of collect([REPORTER_STREAM]).lines) results.apply(parser.feed(l));
    // The console's own text arrives too: the same results, printed.
    for (const l of ["MixedTest#test_pass = 0.00 s = .", "1 runs, 1 assertions, 0 failures, 0 errors, 0 skips"])
      results.apply(parser.feed(l));
    const node = (name: string) => results.get(["MixedTest", name].join("\u0000"))!;

    it("builds the tree with statuses, times and failure text", () => {
      expect(nodeStatus(node("test_pass"))).toBe("passed");
      expect(nodeStatus(node("test_fail"))).toBe("failed");
      expect(nodeStatus(node("test_skip"))).toBe("skipped");
      expect(node("test_fail").output).toEqual(["Expected: 4", "  Actual: 3"]);
      expect(node("test_pass").durationMs).toBeCloseTo(0.063, 3);
    });

    it("gives every test its real file and line, passed or not", () => {
      for (const [name, line] of [
        ["test_pass", 4],
        ["test_fail", 5],
        ["test_prints", 8],
        ["test_skip", 7],
      ] as const)
        expect(node(name).location).toEqual({ path: F, line, resolve: "path" });
    });

    it("summarises from the reporter, and ignores the repeated text", () => {
      expect(results.summary).toMatchObject({ passed: 2, failed: 1, skipped: 1 });
      expect(results.get("MixedTest")!.children).toHaveLength(4);
    });
  });

  it("a real location replaces the place to search for", () => {
    const results = new TestResults();
    results.apply(parseAll(rubyParser(), "MixedTest#test_pass = 0.00 s = ."));
    const id = ["MixedTest", "test_pass"].join("\u0000");
    expect(results.get(id)!.location?.resolve).toBe("rubyTest");
    results.apply([
      { type: "location", path: ["MixedTest", "test_pass"], location: { path: F, line: 4, resolve: "path" } },
    ]);
    expect(results.get(id)!.location).toEqual({ path: F, line: 4, resolve: "path" });
  });
});

// Captured from `rspec --order defined` (RSpec 3.13, Ruby 3.4) with the IDE's reporter; paths shortened. The
// progress formatter prints its dot after the reporter's record.
const S = "/p/spec/user_spec.rb";
const RSPEC_STREAM = [
  `${M}{"t":"group","p":["User"],"f":"${S}","l":5}`,
  `${M}{"t":"start","p":["User","is valid"],"f":"${S}","l":6}`,
  "\u001b[32mhello from test\u001b[0m",
  `partial${M}{"t":"printed"}`,
  `${M}{"t":"result","p":["User","is valid"],"s":"passed","d":0.000286,"f":"${S}","l":6,"m":""}`,
  `.${M}{"t":"start","p":["User","example at ./spec/user_spec.rb:17"],"f":"${S}","l":17}`,
  `${M}{"t":"printed"}`,
  `${M}{"t":"result","p":["User","is expected to eq 4"],"from":["User","example at ./spec/user_spec.rb:17"],"s":"failed","d":0.000038,"f":"${S}","l":17,"m":"Failure/Error: it { expect(3).to eq 4 }\\n\\n  expected: 4\\n       got: 3\\n\\n  (compared using ==)\\n# ./spec/user_spec.rb:17:in 'block (2 levels) in <top (required)>'"}`,
  `F${M}{"t":"start","p":["User","todo"],"f":"${S}","l":18}`,
  `${M}{"t":"printed"}`,
  `${M}{"t":"result","p":["User","todo"],"s":"skipped","d":0.000005,"f":"${S}","l":18,"m":"Not yet implemented"}`,
  `*${M}{"t":"group","p":["User","#name"],"f":"${S}","l":22}`,
  `${M}{"t":"start","p":["User","#name","has name Zoë"],"f":"${S}","l":3}`,
  `${M}{"t":"printed"}`,
  `${M}{"t":"result","p":["User","#name","has name Zoë"],"s":"passed","d":0.000041,"f":"${S}","l":3,"m":""}`,
  `.${M}{"t":"result","p":["An error occurred in an \`after(:context)\` hook."],"s":"failed","f":"${S}","l":27,"m":"RuntimeError:\\nctx"}`,
  "An error occurred in an `after(:context)` hook.",
  "",
  `${M}{"t":"summary","runs":5,"failures":1,"errors":1,"skips":1,"d":0.032}`,
  "Finished in 0.032 seconds (files took 0.05 seconds to load)",
  "",
].join("\n");

describe("the IDE's RSpec reporter", () => {
  const collect = (chunks: string[]) => {
    const lines: string[] = [];
    const out = new RubyTestOutput((line) => lines.push(line));
    const shown = chunks.map((c) =>
      out
        .feed(c)
        .map((o) => (o as { text: string }).text)
        .join(""),
    );
    const rest = out.end().map((o) => (o as { text: string }).text);
    return { text: [...shown, ...rest].join(""), shown, lines };
  };
  const results = new TestResults();
  const parser = rubyParser();
  for (const l of collect([RSPEC_STREAM]).lines) results.apply(parser.feed(l));
  const node = (...path: string[]) => results.get(path.join("\u0000"))!;

  it("nests the examples in their groups, with statuses, places and failure text", () => {
    expect(results.roots.map((n) => n.name)).toEqual(["User", "An error occurred in an `after(:context)` hook."]);
    expect(node("User").children.map((n) => [n.name, nodeStatus(n)])).toEqual([
      ["is valid", "passed"],
      ["is expected to eq 4", "failed"],
      ["todo", "skipped"],
      ["#name", "passed"],
    ]);
    expect(node("User", "#name").location).toEqual({ path: S, line: 22, resolve: "path" });
    expect(node("User", "#name", "has name Zoë").location).toEqual({ path: S, line: 3, resolve: "path" });
    expect(node("User", "is expected to eq 4").output).toEqual([
      "Failure/Error: it { expect(3).to eq 4 }",
      "  expected: 4",
      "       got: 3",
      "  (compared using ==)",
      "# ./spec/user_spec.rb:17:in 'block (2 levels) in <top (required)>'",
    ]);
    expect(results.summary).toEqual({ passed: 2, failed: 2, skipped: 1, durationMs: 32 });
    expect(results.counts()).toEqual({ passed: 2, failed: 2, skipped: 1, running: 0, total: 5 });
  });

  it("gives an example what it printed, not the formatter's progress", () => {
    expect(node("User", "is valid").output).toEqual(["hello from test", "partial"]);
    expect(node("User", "#name", "has name Zoë").output).toEqual([]);
    expect(node("User", "todo").output).toEqual(["Not yet implemented"]);
  });

  it("leaves the console as RSpec prints it, however the output is cut", () => {
    const text =
      "\u001b[32mhello from test\u001b[0m\npartial.F*.An error occurred in an `after(:context)` hook.\n\n" +
      "Finished in 0.032 seconds (files took 0.05 seconds to load)\n";
    for (const cut of [[RSPEC_STREAM], RSPEC_STREAM.split(""), RSPEC_STREAM.match(/[\s\S]{1,7}/g)!]) {
      const got = collect(cut);
      expect(got.text).toBe(text);
      expect(got.lines).toEqual(collect([RSPEC_STREAM]).lines);
    }
  });

  it("shows an unfinished line at once: progress without the reporter, a debugger's prompt", () => {
    expect(collect([".", ".F", "\n", "[1] pry(main)> ", "exit\n"]).shown).toEqual([
      ".",
      ".F",
      "\n",
      "[1] pry(main)> ",
      "exit\n",
    ]);
    // What may begin a record waits.
    expect(collect(["a@@OPEN", "x\r", "\nb@", "@OPENIDEA@@{}", "\nc"]).shown).toEqual(["a", "@@OPENx", "\nb", "", "c"]);
    expect(collect(["mail@", "example.com"]).text).toBe("mail@example.com\n");
    expect(collect(["mail@"]).text).toBe("mail@\n");
  });
});
