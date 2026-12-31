import { Text } from "@codemirror/state";
import { expect, it } from "vitest";
import { lineBounds } from "./doubleClickLine";

it("keeps interior whitespace and Unicode intact in line content", () => {
  const doc = Text.of(["first", "\t  变量  = '🐈';  \t", "last"]);
  const line = doc.line(2);
  for (const pos of [line.from, line.from + 6, line.to]) {
    const { from, to } = lineBounds(doc, pos, "lineContent");
    expect(doc.sliceString(from, to)).toBe("变量  = '🐈';");
  }
});

it("never crosses into the next line when trimming blank lines", () => {
  const doc = Text.of(["", "   \t", "last"]);
  expect(lineBounds(doc, 0, "lineContent")).toEqual({ from: 0, to: 0 });
  expect(lineBounds(doc, 2, "lineContent")).toEqual({ from: 5, to: 5 });
});

it("includes only an existing newline in entire-line mode", () => {
  const doc = Text.of(["  a  ", "", "  b"]);
  expect(lineBounds(doc, 3, "entireLine")).toEqual({ from: 0, to: 6 });
  expect(lineBounds(doc, 6, "entireLine")).toEqual({ from: 6, to: 7 });
  expect(lineBounds(doc, doc.length, "entireLine")).toEqual({ from: 7, to: doc.length });
  expect(lineBounds(Text.empty, 0, "entireLine")).toEqual({ from: 0, to: 0 });
});
