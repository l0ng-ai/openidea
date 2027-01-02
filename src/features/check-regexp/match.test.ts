import { describe, expect, it } from "vitest";
import { checkRegExp } from "./match";

describe("checkRegExp", () => {
  it.each([
    ["the whole sample", "a+", "", "aaa", { kind: "match", from: 0, to: 3 }],
    ["a part of it", "b+", "", "abbc", { kind: "match", from: 1, to: 3 }],
    ["an empty string", "x*", "", "abc", { kind: "match", from: 0, to: 0 }],
    ["nothing", "x", "", "abc", { kind: "noMatch" }],
    ["the first alternative, as JavaScript does", "a|ab", "", "ab", { kind: "match", from: 0, to: 1 }],
    ["another case with i", "ABC", "i", "abc", { kind: "match", from: 0, to: 3 }],
    ["a later line with m", "^b$", "m", "a\nb", { kind: "match", from: 2, to: 3 }],
    ["no later line without m", "^b$", "", "a\nb", { kind: "noMatch" }],
    ["a line break with s", "a.b", "s", "a\nb", { kind: "match", from: 0, to: 3 }],
    ["only the start with y", "b", "y", "ab", { kind: "noMatch" }],
    ["a surrogate pair as one character with u", "^.$", "u", "😀", { kind: "match", from: 0, to: 2 }],
  ])("finds %s", (_name, source, flags, sample, expected) => {
    expect(checkRegExp(source, flags, sample)).toEqual(expected);
  });

  it("gives the engine's reason for a syntax error, without the expression", () => {
    const result = checkRegExp("(a$&", "g", "");
    expect(result).toEqual({ kind: "invalid", message: "Unterminated group" });
  });

  it("treats an unknown flag as an error of the expression", () => {
    expect(checkRegExp("a", "k", "a").kind).toBe("invalid");
  });

  /** An engine without the syntax `missing` matches. */
  const without = (missing: RegExp) => (source: string, flags: string) => {
    if (missing.test(`/${source}/${flags}`)) throw new SyntaxError("Invalid regular expression: unsupported");
    return new RegExp(source, flags);
  };

  it.each([
    ["lookbehind", "(?<" + "=a)b", "", /\(\?<[=!]/, "(?<" + "="],
    ["the v flag", "[a&&b]", "v", /\/\w*v\w*$/, "v"],
    ["modifiers", "(?i:a)b", "", /\(\?i:/, "(?i:"],
    ["repeated group names", "(?<y>a)|(?<y>b)", "", /\(\?<(\w)>.*\(\?<\1>/, "(?<y>a)|(?<y>"],
    ["a Unicode property", "\\p{L}\\p{Script=New}", "u", /Script=New/, "\\p{Script=New}"],
  ])("does not call %s wrong when only the engine lacks it", (_name, source, flags, missing, syntax) => {
    expect(checkRegExp(source, flags, "", without(missing))).toEqual({ kind: "unsupported", syntax });
  });

  it("still reports a mistake next to newer syntax the engine supports", () => {
    expect(checkRegExp("(?<" + "=a)b(", "", "").kind).toBe("invalid");
  });
});
