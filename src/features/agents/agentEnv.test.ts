import { describe, expect, it } from "vitest";
import { formatAgentEnv, keepLineBreaks, parseAgentEnv } from "./agentEnv";

const parse = (text: string) => parseAgentEnv(text, (pair) => new Error(pair));

describe("agent environment field", () => {
  it.each([
    ["a semicolon", "C:\\a;D:\\b"],
    ["what reads as another variable", "a;B=c"],
    ["line breaks", "-----BEGIN-----\nkey=\n-----END-----\n"],
    ["spaces around", " x "],
    ["single quotes", "'x'"],
    ["double quotes", '"x"'],
    ["both quotes and a semicolon", `it's "a;b"`],
    ["an opening quote only", "'x"],
    ["a lone quote", '"'],
    ["doubled quotes", "''a;''"],
    ["a trailing backslash", "C:\\dir\\"],
    ["a UNC path and a semicolon", "\\\\srv\\a;\\\\srv\\b\\"],
    ["nothing", ""],
  ])("reads back a value with %s", (_, value) => {
    const env = { FIRST: value, SECOND: "2" };
    expect(parse(formatAgentEnv(env))).toEqual(env);
  });

  it("leaves other values unquoted", () => {
    const env = { DIR: "C:\\dir\\", JSON: '{"a": "b"}', NAME: "it's" };
    expect(formatAgentEnv(env)).toBe(`DIR=C:\\dir\\; JSON={"a": "b"}; NAME=it's`);
  });

  it.each([
    [`A="x;y"; B=1`, { A: "x;y", B: "1" }],
    [`A = 'x;y' ;B=1`, { A: "x;y", B: "1" }],
    ["A=1\nB='2\n3'\n;;", { A: "1", B: "2\n3" }],
    ["A=''; B=1", { A: "", B: "1" }],
    // Not a quoted value: text follows the closing quote, or there is none.
    [`A="x" y; B=1`, { A: '"x" y', B: "1" }],
    ["A='x; B=1", { A: "'x", B: "1" }],
  ])("reads %j", (text, env) => {
    expect(parse(text)).toEqual(env);
  });

  it.each([
    ["A=1; BROKEN", "BROKEN"],
    ["A=x;y", "y"],
    ["1A='x;y'; B=1", "1A='x;y'"],
  ])("rejects %j", (text, pair) => {
    expect(() => parse(text)).toThrow(new Error(pair));
  });

  it("adds a variable named like an object member", () => {
    expect(keepLineBreaks({}, { toString: "1" })).toEqual({ toString: "1" });
  });

  it("keeps the line breaks of a value that was not edited", () => {
    const old = { KEY: "a\nb\n", OTHER: "c\nd" };
    expect(keepLineBreaks(old, { KEY: "ab", OTHER: "cde", NEW: "1" })).toEqual({
      KEY: "a\nb\n",
      OTHER: "cde",
      NEW: "1",
    });
  });
});
