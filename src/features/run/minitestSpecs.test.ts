import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { gutterTestState } from "./runGutter";
import { detectRunTargets, targetConfig } from "./targets";
import { TestResults } from "./testing/results";
import { clearTestStates, onTestStatesChanged, recordTestStates } from "./testing/states";

const FILE = "test/cart_test.rb";

const SRC = `require "minitest/autorun"

module Shop
  describe Cart do
    before { @cart = Cart.new }

    it "starts empty" do
      _(@cart).must_be_empty
    end

    describe "#add" do
      it("adds an item (once)") { _(@cart.add(1).size).must_equal 1 }
      specify 'keeps the "last" one' do
      end
      it "is pending"
    end

    describe :total, "with a discount" do
      it "costs $5 / month" do
      end
    end
  end
end

class OrderTest < Minitest::Spec
  it "ships" do
  end

  describe "paid" do
    it "sends a receipt" do
    end
  end
end
`;

const config = (kind: string, args: string[]): RunConfig => ({
  id: kind,
  name: kind,
  kind,
  command: "bundle",
  args,
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
});
const RAKE = config("rake", ["exec", "rake", "test"]);
const RUBY = config("ruby", ["-e", "RUNNER", "test"]);

const targetsOf = (src: string, path = FILE) => detectRunTargets(src, path);
const names = (src: string, path = FILE) => targetsOf(src, path).map((t) => t.name);
const target = (name: string, src = SRC) => targetsOf(src).find((t) => t.name === name)!;
const filterArg = (name: string, base = RUBY, src = SRC) =>
  targetConfig(target(name, src), FILE, [base], src)?.args.at(-1);

/** The `Class#method` names the filter of a target selects, as Minitest reads it. */
const selects = (name: string, tests: string[], src = SRC) => {
  const re = new RegExp(/\/(.*)\//.exec(filterArg(name, RUBY, src)!)![1]!, "u");
  return tests.filter((t) => re.test(t));
};

describe("Minitest::Spec run targets", () => {
  afterEach(clearTestStates);

  it("finds groups and their examples", () => {
    expect(targetsOf(SRC).map((t) => [t.kind, t.name, t.line + 1])).toEqual([
      ["suite", "Cart", 4],
      ["test", "Cart#starts empty", 7],
      ["suite", "Cart::#add", 11],
      ["test", "Cart::#add#adds an item (once)", 12],
      ["test", 'Cart::#add#keeps the "last" one', 13],
      ["test", "Cart::#add#is pending", 15],
      ["suite", "Cart::total::with a discount", 18],
      ["test", "Cart::total::with a discount#costs $5 / month", 19],
      ["suite", "OrderTest", 25],
      ["test", "OrderTest#ships", 26],
      ["suite", "OrderTest::paid", 29],
      ["test", "OrderTest::paid#sends a receipt", 30],
    ]);
  });

  it("runs one example by a regexp over its numbered method", () => {
    expect(filterArg("Cart#starts empty")).toBe(String.raw`--name=/^(?:Shop::)?Cart#test_\d+_starts\x20empty$/`);
    const tests = [
      "Shop::Cart#test_0001_starts empty",
      "Cart#test_0012_starts empty",
      "Cart#test_0001_starts empty too",
    ];
    expect(selects("Cart#starts empty", tests)).toEqual(tests.slice(0, 2));
  });

  it("runs a group with the groups inside it, and no other", () => {
    const tests = [
      "Shop::Cart#test_0001_a",
      "Shop::Cart::#add#test_0001_b",
      "Shop::Cartoon#test_0001_c",
      "Basket#test_x",
    ];
    expect(selects("Cart", tests)).toEqual(tests.slice(0, 2));
    expect(selects("Cart::#add", tests)).toEqual([tests[1]]);
  });

  it("runs a class with its groups, which older versions of Minitest name without the class", () => {
    const tests = [
      "OrderTest#test_0001_ships",
      "OrderTest::paid#test_0001_sends a receipt",
      "paid#test_0001_sends a receipt",
    ];
    expect(selects("OrderTest", tests)).toEqual(tests);
    expect(selects("OrderTest#ships", tests)).toEqual([tests[0]]);
    expect(selects("OrderTest::paid", tests)).toEqual(tests.slice(1));
    expect(selects("OrderTest::paid#sends a receipt", tests)).toEqual(tests.slice(1));
  });

  it("quotes the filter for the shell rake runs", () => {
    expect(filterArg("Cart::total::with a discount#costs $5 / month", RAKE)).toBe(
      String.raw`TESTOPTS=--name="/^(?:Shop::)?Cart::total::with\x20a\x20discount#test_\d+_costs\x20\x245\x20\x2f\x20month$/"`,
    );
    expect(filterArg("OrderTest", RAKE)).toBe(`TESTOPTS=--name="/^(?:OrderTest|paid)(?:::.+)?#test_/"`);
  });

  it("matches interpolated descriptions by their fixed part", () => {
    const src = 'describe "v#{VERSION["x"]}" do\n  it "adds #{n} \\"items\\" #1" do\n  end\nend\n';
    expect(names(src)).toEqual(['v#{VERSION["x"]}', 'v#{VERSION["x"]}#adds #{n} "items" #1']);
    const tests = ['v2#test_0003_adds 7 "items" #1', "v2#test_0003_adds 7"];
    expect(selects('v#{VERSION["x"]}#adds #{n} "items" #1', tests, src)).toEqual([tests[0]]);
  });

  it("leaves out what has no known name, and everything inside it", () => {
    expect(
      names('describe klass do\n  it "a" do\n  end\n  describe "b" do\n    it "c" do\n    end\n  end\nend\n'),
    ).toEqual([]);
    expect(names('RSpec.describe Cart do\n  describe "b" do\n    it "c" do\n    end\n  end\nend\n')).toEqual([]);
    // Such an example runs with its group.
    expect(names('describe "a" do\n  it name do\n  end\n  it "x" + y do\n  end\nend\n')).toEqual(["a"]);
    for (const name of ['"#{k}"', '"#{a}: #{b}"', '"#{[1].map { |x| x }} b"', "API_NAME", "Shop::API_NAME"])
      expect(names(`describe ${name} do\n  it "b" do\n  end\nend\n`), name).toEqual([]);
    expect(names('describe "a", js: true do\n  it "b" do\n  end\nend\n')).toEqual([]);
    expect(names('describe Cart.new do\n  it "b" do\n  end\nend\n')).toEqual([]);
  });

  it("needs a group or a test class around an example, and a file that isn't RSpec's", () => {
    expect(names('it "a" do\nend\nclass Plain\n  it "b" do\n  end\nend\n')).toEqual([]);
    expect(names('describe "empty" do\n  let(:a) { 1 }\nend\n')).toEqual([]);
    expect(names(SRC, "test/cart_spec.rb")).toEqual([]);
    expect(names(SRC, "spec/cart_spec.rb")).toEqual([]);
    expect(names(SRC, "lib/cart.rb")).toEqual([]);
  });

  it("keeps a module's icon for test classes: groups inside a module don't have its name", () => {
    const cls = "  class ATest < Minitest::Test\n    def test_a\n    end\n  end\n";
    expect(names(`module M\n  describe "g" do\n    it "x" do\n    end\n  end\n${cls}end\n`)).toEqual([
      "M",
      "g",
      "g#x",
      "M::ATest",
      "M::ATest#test_a",
    ]);
    expect(filterArg("M::ATest", RUBY, `module M\n${cls}end\n`)).toBe("--name=/^M::ATest#/");
  });

  it("runs Rails' tests inside a group, which minitest-spec-rails numbers as examples", () => {
    const src =
      'class HostTest < ActiveSupport::TestCase\n  test "top" do\n  end\n  describe "images" do\n    test "lists  all (x)" do\n    end\n  end\nend\n';
    expect(names(src)).toEqual([
      "HostTest",
      "HostTest#test_top",
      "HostTest::images",
      "HostTest::images#lists  all (x)",
    ]);
    const tests = [
      "HostTest::images#test_lists_all_(x)",
      "images#test_lists_all_(x)",
      "HostTest::images#test_0001_lists  all (x)",
      "HostTest#test_lists_all_(x)",
    ];
    expect(selects("HostTest::images#lists  all (x)", tests, src)).toEqual(tests.slice(0, 3));
  });

  describe("Rails' tests of a class", () => {
    const src = `class HostTest < ActiveSupport::TestCase
  test "ships  the order (now)" do
  end
  test "404 page" do
  end
  test "page" do
  end
  def test_plain
  end
end
`;
    // Printed for this file without and with minitest-spec-rails 7.4.1.
    const plain = ["test_ships_the_order_(now)", "test_404_page", "test_page", "test_plain"];
    const numbered = ["test_0001_ships  the order (now)", "test_0002_404 page", "test_0003_page", "test_plain"];
    const full = (tests: string[]) => tests.map((t) => `HostTest#${t}`);

    it("run under both of their names", () => {
      expect(names(src)).toEqual(["HostTest", ...full(plain)]);
      for (const run of [plain, numbered])
        for (const at of [0, 1, 2])
          expect(selects(`HostTest#${plain[at]}`, [...full(run), "HostTest::a#test_0003_page"], src)).toEqual([
            `HostTest#${run[at]}`,
          ]);
      expect(filterArg("HostTest#test_plain", RUBY, src)).toBe("--name=HostTest#test_plain");
    });

    it("show the newest result when a test added above changes the number", () => {
      const state = () => gutterTestState(target("HostTest#test_page", src), FILE);
      const listener = vi.fn();
      const off = onTestStatesChanged(listener);
      for (const [number, status] of [
        ["0003", "failed"],
        ["0004", "passed"],
        ["0003", "failed"],
      ] as const) {
        const results = new TestResults();
        results.apply([{ type: "result", path: ["HostTest", `test_${number}_page`], status }]);
        recordTestStates(results);
        expect(state()).toBe(status);
      }
      expect(listener).toHaveBeenCalledTimes(3);
      off();
    });

    it("show a failure of any test an interpolated name stands for", () => {
      const src =
        'class HostTest < ActiveSupport::TestCase\n  [1, 2].each do |n|\n    test "adds #{n} items" do\n    end\n  end\nend\n';
      const run = (statuses: Record<string, "passed" | "failed">) => {
        const results = new TestResults();
        results.apply(
          Object.entries(statuses).map(([name, status]) => ({ type: "result", path: ["HostTest", name], status })),
        );
        recordTestStates(results);
        return gutterTestState(target("HostTest#test_adds_#{n}_items", src), FILE);
      };
      expect(run({ test_drops_1_items: "failed" })).toBeNull();
      expect(run({ test_adds_1_items: "failed", test_adds_2_items: "passed" })).toBe("failed");
      // A run of the other one alone doesn't change that.
      expect(run({ test_adds_2_items: "passed" })).toBe("failed");
      expect(run({ test_adds_1_items: "passed", test_adds_2_items: "passed" })).toBe("passed");
    });

    it("tell apart names that differ in an emoji", () => {
      const emoji =
        'class T < ActiveSupport::TestCase\n  test "party 🎉" do\n  end\n  test "party 🚀" do\n  end\nend\n';
      const tests = ["T#test_party_🎉", "T#test_party_🚀", "T#test_0001_party 🎉", "T#test_0002_party 🚀"];
      expect(selects("T#test_party_🎉", tests, emoji)).toEqual([tests[0], tests[2]]);
    });

    it("show the last result under both of their names, wherever a failure is located", () => {
      for (const run of [plain, numbered]) {
        clearTestStates();
        const results = new TestResults();
        for (const [at, test] of run.entries()) {
          const path = ["HostTest", test];
          results.apply([
            { type: "result", path, status: at === 1 ? "failed" : "passed" },
            { type: "location", path, location: { path: "/app/test/helper.rb", line: 2, resolve: "path" } },
          ]);
        }
        recordTestStates(results);
        expect(plain.map((t) => gutterTestState(target(`HostTest#${t}`, src), FILE))).toEqual([
          "passed",
          "failed",
          "passed",
          "passed",
        ]);
      }
    });
  });

  it("reads on after a heredoc that isn't indented", () => {
    const src = (open: string, end: string) =>
      `describe "a" do\n  it "b" do\n    x = ${open}\ntext\ndescribe "text" do\n  it "text" do\n${end}\n  end\n  it "c" do\n  end\nend\n`;
    for (const [open, end] of [
      ["<<~EOS", "    EOS"],
      ["f(<<-'eos', 1)", "eos"],
      ["<<EOS", "EOS"],
    ] as const)
      expect(names(src(open, end))).toEqual(["a", "a#b", "a#c"]);
    // Named in a string or a comment, it is none.
    for (const mention of ['it "parses <<~EOS blocks" do', "it 'b' do # like <<~EOS"])
      expect(
        names(`describe "a" do\n  ${mention}\n  end\n  it "c" do\n    x = <<~EOS\n    EOS\n  end\nend\n`),
      ).toHaveLength(3);
    // Two on a line, one after the other; an append is none.
    expect(
      names(
        'describe "a" do\n  it "b" do\n    f(<<~A, <<~B)\nx\nA\ny\nB\n    @l <<ITEM\n  end\n  it "c" do\n  end\nend\n',
      ),
    ).toEqual(["a", "a#b", "a#c"]);
  });

  it("treats context as describe", () => {
    const src = 'describe "a" do\n  context "when empty" do\n    it "b" do\n    end\n  end\nend\n';
    expect(names(src)).toEqual(["a", "a::when empty", "a::when empty#b"]);
    expect(selects("a::when empty#b", ["a::when empty#test_0001_b", "a#test_0001_b"], src)).toHaveLength(1);
  });

  it("matches escapes Ruby replaces, and keeps those it drops the backslash of", () => {
    const src = String.raw`describe "a" do
  it "splits \t \u00e9 \* \\n \#{x}" do
  end
end
`;
    const name = targetsOf(src)[1]!.name;
    expect(selects(name, ["a#test_0001_splits \t é * \\n #{x}", "a#test_0001_splits \t é * n #{x}"], src)).toHaveLength(
      1,
    );
  });

  it("looks a class up in the modules around the group only", () => {
    const src = (cls: string) =>
      `module A\n  module B\n    describe ${cls} do\n      it "x" do\n      end\n    end\n  end\nend\n`;
    const tests = ["A::B::Cart#test_0001_x", "A::Cart#test_0001_x", "Cart#test_0001_x", "Admin::Cart#test_0001_x"];
    expect(selects("Cart", tests, src("Cart"))).toEqual(tests.slice(0, 3));
    expect(selects("Cart", tests, src("::Cart"))).toEqual([tests[2]]);
  });

  it("a group doesn't run another whose description starts with its own and a #", () => {
    const src = 'describe "Cart" do\n  it "x" do\n  end\nend\n';
    expect(selects("Cart", ["Cart#test_0001_x", "Cart#add#test_0001_x"], src)).toEqual(["Cart#test_0001_x"]);
  });

  it("a group holding only a test class is no suite: the class doesn't have its name", () => {
    const src = 'describe "g" do\n  class ATest < Minitest::Test\n    def test_a\n    end\n  end\nend\n';
    expect(names(src)).toEqual(["ATest", "ATest#test_a"]);
  });

  it("does not stall on an unfinished description", () => {
    const src = `describe "${"#{a}\\d".repeat(5000)}\ndescribe "${"#{".repeat(5000)}\ndescribe "ok" do\n  it "a" do\n  end\nend\n`;
    expect(names(src)).toEqual(["ok", "ok#a"]);
  });

  it("runs a test method inside a group", () => {
    const src = 'describe "a" do\n  def test_one?\n  end\nend\n';
    expect(names(src)).toEqual(["a", "a#test_one?"]);
    expect(selects("a#test_one?", ["a#test_one?", "a#test_one", "b#test_one?"], src)).toEqual(["a#test_one?"]);
  });

  it("escapes text that isn't ASCII, which Ruby reads as bytes outside a UTF-8 locale", () => {
    const src = 'describe "é" do\n  it "ж 🎉!" do\n  end\nend\n';
    expect(filterArg("é#ж 🎉!", RUBY, src)).toBe(String.raw`--name=/^\u00e9#test_\d+_\u0436\x20\u{1f389}\x21$/`);
    expect(selects("é#ж 🎉!", ["é#test_0001_ж 🎉!", "é#test_0001_ж 🚀!", "é#test_0001_ж !"], src)).toHaveLength(1);
  });

  it("runs examples without a description with their group", () => {
    expect(names('describe "a" do\n  it { _(1).must_equal 1 }\n  specify do\n  end\nend\n')).toEqual(["a"]);
  });

  it("shows the last result on examples and groups", () => {
    const results = new TestResults();
    results.apply([
      { type: "result", path: ["Shop::Cart", "test_0001_starts empty"], status: "passed" },
      { type: "result", path: ["Shop::Cart::#add", "test_0001_adds an item (once)"], status: "failed" },
      { type: "result", path: ["paid", "test_0001_sends a receipt"], status: "passed" },
    ]);
    recordTestStates(results);
    const state = (name: string) => gutterTestState(target(name), FILE);
    expect(state("Cart#starts empty")).toBe("passed");
    expect(state("Cart::#add#adds an item (once)")).toBe("failed");
    expect(state("Cart::#add")).toBe("failed");
    // A group fails with a group inside it, as it runs both.
    expect(state("Cart")).toBe("failed");
    expect(state("OrderTest::paid#sends a receipt")).toBe("passed");
    expect(state("Cart::#add#is pending")).toBeNull();
    expect(state("OrderTest")).toBe("passed");
  });

  it("leaves out the results of a group of the same name in another file", () => {
    const src = 'describe Cart do\n  it "x" do\n  end\nend\n';
    const results = new TestResults();
    for (const [group, file, status] of [
      ["Cart", "/app/test/cart_test.rb", "passed"],
      ["Admin::Cart", "/app/test/admin/cart_test.rb", "failed"],
    ] as const)
      results.apply([
        { type: "result", path: [group, "test_0001_x"], status },
        { type: "location", path: [group, "test_0001_x"], location: { path: file, line: 2, resolve: "path" } },
      ]);
    recordTestStates(results);
    expect(gutterTestState(target("Cart", src), FILE)).toBe("passed");
    expect(gutterTestState(target("Cart", src), "test/admin/cart_test.rb")).toBe("failed");
  });
});
