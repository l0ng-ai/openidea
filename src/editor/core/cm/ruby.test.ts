import { describe, expect, it } from "vitest";
import { getIndentation, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { findLanguageDescription, loadSupport } from "./languages";

const support = (await loadSupport(findLanguageDescription("Ruby", "a.rb")!))!;

/** The parts of `code` read as string text, neighbours joined; a line break always separates. */
function strings(code: string): string[] {
  const parts: string[] = [];
  let end = -1;
  support.language.parser.parse(code).iterate({
    enter: ({ name, from, to }) => {
      if (!name.startsWith("string")) return;
      if (from === end) parts[parts.length - 1] += code.slice(from, to);
      else parts.push(code.slice(from, to));
      end = to;
    },
  });
  return parts;
}

/** A line after `code` with a string of its own: a leak would swallow it or turn it inside out. */
const leaks = (code: string) => strings(`${code}\nfoo 'after'\n`).at(-1) !== "'after'";

describe("Ruby heredocs", () => {
  it.each([
    ["a method called on it", "x = <<~SQL.squish\n  it's (\nSQL", ["<<~SQL", "  it's (", "SQL"]],
    ["closing brackets after it", "foo(<<~SQL)\n  it's\n  SQL", ["<<~SQL", "  it's", "  SQL"]],
    [
      "two on a line",
      "foo(<<~A, <<~'B b')\n  it's\nB b\nA\n  two\"\nB b",
      ["<<~A", "<<~'B b'", "  it's", "B b", "A", '  two"', "B b"],
    ],
    ["no dash", "puts <<EOS\nit's\n  EOS\nEOS", ["<<EOS", "it's", "  EOS", "EOS"]],
    ["a method called with ::", 'Log::puts <<"EOS"\nit\'s\nEOS', ['<<"EOS"', "it's", "EOS"]],
    ["no dash and lower case", "x = <<eos\nit's\neos", ["<<eos", "it's", "eos"]],
    ["no space before it", "x=<<~A\nit's\nA", ["<<~A", "it's", "A"]],
    ["a splat before it", "foo(*<<~A.lines)\nit's\nA", ["<<~A", "it's", "A"]],
    ["a command", "x = <<~`SH`\necho 'a\nSH", ["<<~`SH`", "echo 'a", "SH"]],
    ["a line that only starts with the tag", "x = <<~SQL\nSQLite's\nSQL", ["<<~SQL", "SQLite's", "SQL"]],
    ["blank lines", "x = <<~A.strip\n\n  it's\n\nA", ["<<~A", "  it's", "A"]],
    ["a method named like a variable's method", "sql = x\nfoo.sql <<EOS\nit's\nEOS", ["<<EOS", "it's", "EOS"]],
    ["a keyword before it", "return <<EOS if x\nit's\nEOS", ["<<EOS", "it's", "EOS"]],
  ])("reads %s", (_, code, expected) => {
    expect(strings(code)).toEqual(expected);
    expect(leaks(code)).toBe(false);
  });

  it.each([
    "list <<item",
    "list <<ITEM::NAME",
    "@list <<ITEM",
    "list << ITEM",
    "list<<ITEM",
    "list<<~mask",
    "list<<-offset",
    "foo[0] <<ITEM",
    "1 <<BITS",
    "class <<self",
    "def <<(other)",
    "x.<<(other)",
    "x = 1 << 2",
    "buf = x\nbuf <<CRLF",
    "a ||= b\na <<-OFFSET",
    "def add(list, x)\n  list <<ITEM",
    "list.map { |s| s <<ITEM }",
  ])("reads the << of `%s` as an operator", (code) => {
    expect(strings(code)).toEqual([]);
    expect(leaks(code)).toBe(false);
  });
});

describe("Ruby strings after an operator", () => {
  it.each([
    ["x ? 'a' : \"b\"", ["'a'", '"b"']],
    ["x ?\n  'a' : 'b'", ["'a'", "'b'"]],
    [`{"a":"b",'c':'d'}`, ['"a"', '"b"', "'c'", "'d'"]],
    [`[?a, :"b", x ? :'c' : ?']`, ["?a", "?'"]],
  ])("reads the strings of `%s`", (code, expected) => {
    expect(strings(code)).toEqual(expected);
    expect(leaks(code)).toBe(false);
  });
});

describe("Ruby % literals", () => {
  it.each(['%(a (b) ")', "%q{a {b} '}", "%Q[a [b] ']", "%w[a [b'] c]", '%<a <b> ">', "%r{a{2} '}", "%(a \\) ')"])(
    "reads %s to its own closing bracket",
    (code) => {
      expect(strings(`x = ${code}`)).toEqual([code]);
      expect(leaks(`x = ${code}`)).toBe(false);
    },
  );

  it("nests across lines", () => {
    expect(strings('x = %(a (\n b) "\n c)\ny')).toEqual(["%(a (", ' b) "', " c)"]);
  });

  it("reads code in an interpolation, and its braces", () => {
    const code = "%{a #{b.map { |c| c + 1 }} (d}";
    expect(strings(`x = ${code}`)).toEqual(["%{a #{", "} (d}"]);
    expect(leaks(`x = ${code}`)).toBe(false);
  });

  it("reads the variable of an interpolation without braces", () => {
    expect(strings("x = %(hi #@name, #$stdout #@)")).toEqual(["%(hi #", ", #", " #@)"]);
    expect(leaks("x = %(hi #@name)")).toBe(false);
  });

  it("does not interpolate %q and %w", () => {
    expect(strings("x = %q(a #{b) + c")).toEqual(["%q(a #{b)"]);
  });

  it("keeps other delimiters and the modulo operator", () => {
    expect(strings("x = %q|a (b|")).toEqual(["%q|a (b|"]);
    expect(strings("x = a % (b)")).toEqual([]);
  });
});

describe("Ruby indentation after a literal", () => {
  /** The indentation of the last line of `code`. */
  const indentation = (code: string) => {
    const state = EditorState.create({ doc: code, extensions: [support] });
    syntaxTree(state);
    return getIndentation(state, code.length);
  };

  it.each([
    ["a heredoc with a call", "def a\n  x = <<~SQL.squish\n    it's (\n  SQL\n"],
    ["a nested bracket", "def a\n  x = %(it's (b) \")\n"],
  ])("follows the code around %s", (_, code) => {
    expect(indentation(code)).toBe(2);
  });

  it("follows a line that starts with a % literal", () => {
    expect(indentation("foo 1,\n    2\n%w[a b].each do |n|\n")).toBe(2);
  });

  it("leaves the text of a heredoc alone", () => {
    expect(indentation("def a\n  x = foo(<<~A)\n    text\n")).toBeNull();
  });
});
