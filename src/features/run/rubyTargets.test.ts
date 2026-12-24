import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { detectRunTargets, targetConfig, targetLanguage } from "./targets";

const SRC = `require_relative "../test_helper"

module Outer
  class InnerTest < Minitest::Test
    def test_one = assert true

    def test_two?
      assert true
    end

    def helper = 1
  end

  class Helper
    def test_not_a_test_class = 1
  end
end

class TopTest < ActiveSupport::TestCase
  test "does a thing" do
    assert true
  end
end

module Empty
  class Plain
  end
end
`;

const cfg = (over: Partial<RunConfig> & { id: string; kind: string }): RunConfig => ({
  name: over.id,
  command: "bundle",
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
  ...over,
});

describe("Ruby run targets", () => {
  const targets = detectRunTargets(SRC, "test/unit/test_outer.rb");
  const find = (name: string) => targets.find((t) => t.name === name)!;

  it("is a target language", () => expect(targetLanguage("a.rb")).toBe("ruby"));

  it("finds test classes, the modules holding them, and their test methods", () => {
    expect(targets.map((t) => [t.kind, t.name, t.line])).toEqual([
      ["suite", "Outer", 2],
      ["suite", "Outer::InnerTest", 3],
      ["test", "Outer::InnerTest#test_one", 4],
      ["test", "Outer::InnerTest#test_two?", 6],
      ["suite", "TopTest", 18],
      ["test", "TopTest#test_does_a_thing", 19],
    ]);
    expect(find("Outer").rubyModule).toBe(true);
    expect(find("Outer::InnerTest").path).toEqual(["Outer::InnerTest"]);
    expect(find("Outer::InnerTest#test_one").path).toEqual(["Outer::InnerTest", "test_one"]);
  });

  it("leaves modules without test classes, non-test classes and non-test files alone", () => {
    expect(targets.some((t) => t.name === "Empty" || t.name.includes("Helper"))).toBe(false);
    expect(detectRunTargets(SRC, "lib/outer.rb")).toEqual([]);
    expect(detectRunTargets(SRC, "spec/outer_spec.rb")).toEqual([]);
  });

  describe("run configurations", () => {
    const rake = cfg({ id: "rake:test", kind: "rake", args: ["exec", "rake", "test"] });
    const minitest = cfg({ id: "minitest", kind: "ruby", command: "ruby", args: ["-Ilib", "-e", "RUNNER", "test"] });
    const run = (t: string, base: RunConfig) => targetConfig(find(t), "test/unit/test_outer.rb", [base], SRC)?.args;

    it("one test by its exact name, through rake and through the Minitest runner", () => {
      expect(run("Outer::InnerTest#test_one", rake)).toEqual([
        "exec",
        "rake",
        "test",
        "TEST=test/unit/test_outer.rb",
        "TESTOPTS=--name=Outer::InnerTest#test_one",
      ]);
      expect(run("Outer::InnerTest#test_one", minitest)).toEqual([
        "-Ilib",
        "-e",
        "RUNNER",
        "test/unit/test_outer.rb",
        "--name=Outer::InnerTest#test_one",
      ]);
    });

    describe("a test name with punctuation", () => {
      const filter = (test: string, base: RunConfig) => {
        const src = `class TopTest < ActiveSupport::TestCase\n  test ${test} do\n  end\nend\n`;
        const target = detectRunTargets(src, "test/top_test.rb").find((t) => t.kind === "test")!;
        return targetConfig(target, "test/top_test.rb", [base], src)?.args.at(-1);
      };

      it("is quoted for the shell rake runs, as an exact regexp", () => {
        expect(filter('"returns 404 (not found)"', rake)).toBe(
          String.raw`TESTOPTS=--name="/^TopTest#test_(?:returns_404_\x28not_found\x29|0\d{3}_returns\x20404\x20\x28not\x20found\x29)$/"`,
        );
        expect(filter(`"user's email"`, rake)).toBe(
          String.raw`TESTOPTS=--name="/^TopTest#test_(?:user\x27s_email|0\d{3}_user\x27s\x20email)$/"`,
        );
        expect(filter("'costs $HOME & `x`'", rake)).toBe(
          String.raw`TESTOPTS=--name="/^TopTest#test_(?:costs_\x24HOME_\x26_\x60x\x60|0\d{3}_costs\x20\x24HOME\x20\x26\x20\x60x\x60)$/"`,
        );
      });

      it("has no slashes, which Minitest reads as a regexp", () => {
        expect(filter('"GET /users/1"', minitest)).toBe(
          String.raw`--name=/^TopTest#test_(?:GET_\x2fusers\x2f1|0\d{3}_GET\x20\x2fusers\x2f1)$/`,
        );
      });

      it("escaped quotes in the literal are part of the name", () => {
        expect(filter(String.raw`"says \"hi\" \\ bye"`, minitest)).toBe(
          String.raw`--name=/^TopTest#test_(?:says_\x22hi\x22_\x5c_bye|0\d{3}_says\x20\x22hi\x22\x20\x5c\x20bye)$/`,
        );
        expect(filter(String.raw`'it\'s'`, minitest)).toBe(
          String.raw`--name=/^TopTest#test_(?:it\x27s|0\d{3}_it\x27s)$/`,
        );
        // Single quotes keep the backslash of `\"`.
        expect(filter(String.raw`'a \"b'`, minitest)).toBe(
          String.raw`--name=/^TopTest#test_(?:a_\x5c\x22b|0\d{3}_a\x20\x5c\x22b)$/`,
        );
      });

      it("an interpolated value matches whatever it is at run time", () => {
        expect(filter('"adds #{n} items"', minitest)).toBe(
          String.raw`--name=/^TopTest#test_(?:adds_(?:[\s\S]*_)?items|0\d{3}_adds\x20[\s\S]*\x20items)$/`,
        );
        const matches = (test: string, name: string) => new RegExp(filter(test, minitest)!.slice(8, -1)).test(name);
        expect(matches('"adds #{n} items"', "TopTest#test_adds_3_items")).toBe(true);
        expect(matches('"adds #{n} items"', "TopTest#test_0002_adds 3 items")).toBe(true);
        // `"adds  items"`: a run of whitespace becomes one `_`.
        expect(matches('"adds #{n} items"', "TopTest#test_adds_items")).toBe(true);
        expect(matches('"adds #{n} items"', "TopTest#test_drops_3_items")).toBe(false);
        expect(matches('"adds #{n} items"', "OtherTest#test_adds_3_items")).toBe(false);
        expect(matches('"adds #{n} items"', "TopTest#test_adds_subitems")).toBe(false);
        expect(matches('"#{a} #{b}#{c} adds"', "TopTest#test_1_23_adds")).toBe(true);
        expect(matches(`"in #{h["a"]}: ok"`, "TopTest#test_in_b:_ok")).toBe(true);
        // Only double quotes interpolate.
        expect(matches("'adds #{n} items'", "TopTest#test_adds_3_items")).toBe(false);
        expect(matches("'adds #{n} items'", "TopTest#test_adds_#{n}_items")).toBe(true);
      });

      it("several interpolated values in a row are one wildcard, which fails fast", () => {
        expect(filter('"#{a} #{b} #{c} #{d}#{e} ok"', minitest)).toBe(
          String.raw`--name=/^TopTest#test_(?:[\s\S]*_ok|0\d{3}_[\s\S]*\x20ok)$/`,
        );
      });

      it("a name of punctuation alone is matched as it is", () => {
        expect(filter('"<=>"', minitest)).toBe(
          String.raw`--name=/^TopTest#test_(?:\x3c\x3d\x3e|0\d{3}_\x3c\x3d\x3e)$/`,
        );
      });

      it("a name only known at run time runs with its class", () => {
        for (const name of ['"#{name}"', '"#{a} #{b}"', '"adds #{list.map { |x| x }}"']) {
          const src = `class TopTest < ActiveSupport::TestCase\n  test ${name} do\n  end\nend\n`;
          expect(detectRunTargets(src, "test/top_test.rb").map((t) => t.name)).toEqual(["TopTest"]);
        }
      });

      it("an unfinished literal is no test and does not stall the scan", () => {
        const src = `class TopTest < ActiveSupport::TestCase\n  test "${"\\d".repeat(5000)}\n  test "ok" do\n`;
        expect(detectRunTargets(src, "test/top_test.rb").map((t) => t.name)).toEqual(["TopTest", "TopTest#test_ok"]);
      });
    });

    it("a class runs its own tests, a module the tests of the classes inside it", () => {
      expect(run("Outer::InnerTest", minitest)!.at(-1)).toBe("--name=/^Outer::InnerTest#/");
      expect(run("Outer", minitest)!.at(-1)).toBe("--name=/^Outer::/");
      expect(run("Outer", rake)!.at(-1)).toBe("TESTOPTS=--name=/^Outer::/");
    });
  });
});
