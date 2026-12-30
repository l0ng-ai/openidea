import { describe, expect, it } from "vitest";
import { stripJsonc } from "./jsonc";

describe("stripJsonc", () => {
  it.each([
    ["line and block comments", '// a\n{ /* b, } */ "x": 1 // c\r\n}\n// end', { x: 1 }],
    ["trailing commas", '{ "paths": { "@/*": ["./src/*"], }, }', { paths: { "@/*": ["./src/*"] } }],
    ["a comment between a trailing comma and the bracket", '{ "x": [1, // last\n /* none */ ], }', { x: [1] }],
    [
      "comment and comma look-alikes in strings",
      '{ "u": "http://a/*b*/", "q": "\\"// ,}" }',
      { u: "http://a/*b*/", q: '"// ,}' },
    ],
    ["an unfinished comment at the end", '{ "x": 1 } /* todo', { x: 1 }],
  ])("%s", (_, text, expected) => {
    expect(JSON.parse(stripJsonc(text))).toEqual(expected);
  });
});
