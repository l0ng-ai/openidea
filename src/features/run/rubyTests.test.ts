import { describe, expect, it } from "vitest";
import { findRubyTest } from "./rubyTests";

/** Finds a test in these sources: `file:line`. */
async function find(sources: Record<string, string>, className: string, test: string) {
  const site = await findRubyTest(
    async (pattern) => {
      // JavaScript has backreferences and lookaround, the IDE's search engine does not.
      if (/\\[1-9]|\(\?[=!<]/.test(pattern)) throw new Error(`not supported by the search engine: ${pattern}`);
      return Object.entries(sources).flatMap(([path, text]) => {
        const matches = text
          .split("\n")
          .flatMap((l, line) => (new RegExp(pattern).test(l) ? [{ line, text: l, ranges: [], textOffset: 0 }] : []));
        return matches.length ? [{ path, relPath: path, matches }] : [];
      });
    },
    async (path) => sources[path]!,
    className,
    test,
  );
  return site && `${site.path}:${site.line}`;
}

const RAILS = `class OtherTest < ActiveSupport::TestCase
  test "returns 404 (not found)" do
  end
end
class PageTest < ActiveSupport::TestCase
  test "returns 404 (not found)" do
  end
  test 'it\\'s #1' do
  end
  test("spaced   out") { assert true }
  test "404 page" do
  end
  test "2024 report" do
  end
  def test_ok?
  end
  def test_ok
  end
  def test_save!
  end
end`;

// Names as Minitest 5.11 and 5.25 print them for this file.
const SPEC = `describe Thing do
  describe "nested one" do
    it("works") { true }
    specify "raises here" do
    end
    it { true }
  end
  describe :save do
    it "works" do
    end
  end
  it "works" do
  end
  it "foo bar" do
  end
  it "foo_bar" do
  end
end
describe Thing, "with opts" do
  it "works" do
  end
end
class ThingSpec < Minitest::Spec
  it "works" do
  end
end`;

describe("finding a Minitest test's source", () => {
  const project = {
    "a_other_spec.rb": 'describe Thing2 do\n  it "works" do\n  end\n  describe :save do\n    it "works" do',
    "app/thing.rb": "class Thing\nend",
    "page_test.rb": RAILS,
    "thing_spec.rb": SPEC,
  };

  it.each([
    ["punctuation, in the right class of the file", "test_returns_404_(not_found)", 6],
    ["an escaped quote", "test_it's_#1", 8],
    ["a run of spaces, in parentheses", "test_spaced_out", 10],
    ["a leading number", "test_404_page", 11],
    ["a leading year, like a spec's number", "test_2024_report", 13],
    ["a method ending in ?", "test_ok?", 15],
    ["the same method without it", "test_ok", 17],
    ["a method ending in !", "test_save!", 19],
    ["the class for a test that is not in the file", "test_generated", 5],
  ])("Rails and plain tests: %s", async (_, test, line) => {
    expect(await find(project, "PageTest", test)).toBe(`page_test.rb:${line}`);
  });

  it.each([
    ["its own it, not a nested one's", "Thing", "test_0001_works", 12],
    ["a space", "Thing", "test_0002_foo bar", 14],
    ["an underscore", "Thing", "test_0003_foo_bar", 16],
    ["a nested describe", "Thing::nested one", "test_0001_works", 3],
    ["specify", "Thing::nested one", "test_0002_raises here", 4],
    ["an it without a description", "Thing::nested one", "test_0003_anonymous", 6],
    ["describe of a symbol", "Thing::save", "test_0001_works", 9],
    ["a second description", "Thing::with opts", "test_0001_works", 20],
    ["a spec class", "ThingSpec", "test_0001_works", 24],
    ["the describe, not the class it is about", "Thing", "test_0009_generated", 1],
  ])("specs: %s", async (_, cls, test, line) => {
    expect(await find(project, cls, test)).toBe(`thing_spec.rb:${line}`);
  });

  it("the file that declares the class, for a common method name", async () => {
    const body = "  def test_initialize\n  end\nend";
    const files = { "a.rb": `class TestA\n${body}`, "b.rb": `class TestB\n\n${body}` };
    expect(await find(files, "TestB", "test_initialize")).toBe("b.rb:3");
    expect(await find(files, "TestA", "test_initialize")).toBe("a.rb:2");
  });

  it("namespaced classes, however the modules are written", async () => {
    const nested =
      "module Other\n  class InnerTest\n    def test_a\n  end\nend\nmodule Outer\n  class InnerTest\n    def test_a";
    expect(await find({ "a.rb": nested }, "Outer::InnerTest", "test_a")).toBe("a.rb:8");
    expect(await find({ "a.rb": "class Outer::InnerTest\n  def test_a" }, "Outer::InnerTest", "test_a")).toBe("a.rb:2");
    expect(await find({ "a.rb": nested }, "Third::InnerTest", "test_b")).toBeNull();
    // Modules without indentation.
    expect(await find({ "a.rb": "module Outer\nclass InnerTest\n  def test_a" }, "Outer::InnerTest", "test_a")).toBe(
      "a.rb:3",
    );
  });

  it("specs of a namespaced constant, not the constant", async () => {
    const files = {
      "lib/parser.rb": "module Gem\n  class Parser\n  end\nend",
      "other_spec.rb": 'describe Gem do\n  it "works" do',
      "parser_spec.rb": 'describe Gem::Parser do\n  describe "#parse" do\n    it "works" do',
      "bar_spec.rb": 'module Gem\n  class BarSpec < Minitest::Spec\n    it "works" do',
    };
    expect(await find(files, "Gem::Parser::#parse", "test_0001_works")).toBe("parser_spec.rb:3");
    expect(await find(files, "Gem::BarSpec", "test_0001_works")).toBe("bar_spec.rb:3");
  });

  it("an inherited test of the same file, not a later class's", async () => {
    const files = {
      "a.rb":
        "class BaseTest\n  def test_saves\n  end\nend\nclass ChildTest < BaseTest\nend\nclass Later\n  def test_x\n  end",
    };
    expect(await find(files, "ChildTest", "test_saves")).toBe("a.rb:2");
    expect(await find(files, "ChildTest", "test_x")).toBe("a.rb:5");
  });

  it("a backslash, which single quotes keep", async () => {
    const files = { "a.rb": "describe 'A' do\n  it 'matches \\d+' do\n  end\n  it \"says \\\"hi\\\"\" do" };
    expect(await find(files, "A", "test_0001_matches \\d+")).toBe("a.rb:2");
    expect(await find(files, "A", 'test_0002_says "hi"')).toBe("a.rb:4");
  });

  it("specs of the same name by their number", async () => {
    const files = {
      "a.rb":
        'describe "A" do\n  it { a }\n  describe "B" do\n    it { b }\n  end\n  it { c }\n  it "w" do\n  end\n  it "w" do',
    };
    expect(await find(files, "A", "test_0001_anonymous")).toBe("a.rb:2");
    expect(await find(files, "A", "test_0002_anonymous")).toBe("a.rb:6");
    expect(await find(files, "A", "test_0004_w")).toBe("a.rb:9");
    // Specs made in a loop have other numbers than the source shows.
    expect(await find(files, "A", "test_0012_w")).toBe("a.rb:7");
  });

  it("a test below a heredoc that holds code", async () => {
    const body = "class ATest\n  def test_a\n    x = <<~RUBY\nclass Foo\n  def test_b\n    RUBY\n  end\n  def test_b\n";
    expect(await find({ "a.rb": body }, "ATest", "test_b")).toBe("a.rb:8");
    // Not a heredoc: nothing ends it.
    expect(await find({ "a.rb": "class ATest\n  LIST <<ITEM\n  def test_b" }, "ATest", "test_b")).toBe("a.rb:3");
  });

  it("any method of the name for a class made at run time, and nothing when there is none", async () => {
    const files = { "a.rb": "Made = Class.new(Minitest::Test) do\n  def test_x?\n  end\n  def test_x\n  end\nend" };
    expect(await find(files, "Made", "test_x")).toBe("a.rb:4");
    expect(await find(files, "Made", "test_y")).toBeNull();
  });
});
