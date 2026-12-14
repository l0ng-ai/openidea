import { expect, it } from "vitest";
import { StringStream } from "@codemirror/language";
import cases from "../../../crates/ide-http/tests/fixtures/splitting.json";
import { httpParser } from "./language";
import { METHODS } from "./scriptScan";

/** 0-based lines the highlighter shows as a request line. */
function requestLines(text: string): number[] {
  const state = httpParser.startState!(2);
  const found: number[] = [];
  text.split("\n").forEach((line, row) => {
    if (!line) return httpParser.blankLine!(state, 2);
    const stream = new StringStream(line, 2, 2);
    while (!stream.eol()) {
      stream.start = stream.pos;
      const style = httpParser.token(stream, state);
      if (style === "keyword" && METHODS.includes(stream.current())) found.push(row);
    }
  });
  return found;
}

// The same cases as `ide-http`'s `splitting_corpus`: the editor and the parser must agree.
it.each(cases.filter((c) => !c.error))("splits like the parser: $name", ({ text, lines }) => {
  expect(requestLines(text)).toEqual(lines);
});
