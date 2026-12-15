import { expect, it } from "vitest";
import { StringStream } from "@codemirror/language";
import { Text } from "@codemirror/state";
import cases from "../../../crates/ide-http/tests/fixtures/splitting.json";
import { fileReferenceAt } from "./fileNavigation";
import { httpParser } from "./language";
import { isDirectivePosition, METHODS } from "./scriptScan";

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
it.each(cases.filter((c) => !c.error))("splits like the parser: $name", ({ text, lines, runs }) => {
  expect(requestLines(text)).toEqual(lines!.filter((line) => !runs!.includes(line)));
  const all = text.split("\n");
  const directives = all.flatMap((line, row) =>
    /^run\s/.test(line) && isDirectivePosition(all, row + 1) ? [row] : [],
  );
  expect(directives).toEqual(runs);
});

const lines = [
  "import ./top.http", // 1
  "< {%", // 2
  "const s = 1;", // 3
  "// still script", // 4
  "%}", // 5
  "import ./second.http", // 6
  "> {%",
  "import ./script.http", // 8
  "%}",
  "run #login", // 10
  "POST https://example.test/",
  "Accept: */*",
  "",
  "import ./body.http", // 14
  "###",
  "run ./after.http", // 16
];

it("reads import and run only outside scripts and requests", () => {
  const read = lines.map((_, i) => i + 1).filter((n) => isDirectivePosition(lines, n));
  // Line 2 opens the script and line 11 is the request line: neither is inside anything yet.
  expect(read).toEqual([1, 2, 6, 7, 10, 11, 16]);
});

it("does not navigate from an import inside a script or a body, or from a JavaScript import", () => {
  const doc = Text.of([...lines, 'import { sign } from "sign"', "import sign"]);
  const at = (n: number) => fileReferenceAt(doc, doc.line(n).from + "import ./".length)?.value ?? null;
  expect([1, 8, 14, 16].map(at)).toEqual(["./top.http", null, null, "./after.http"]);
  expect([17, 18].map(at)).toEqual([null, null]);
});

it.each(cases.filter((c) => c.error && /^(run|import)\s/m.test(c.text)))(
  "does not navigate script tails: $name",
  ({ text }) => {
    const all = text.split("\n");
    all.forEach((line, row) => {
      if (/^(run|import)\s/.test(line)) expect(isDirectivePosition(all, row + 1)).toBe(false);
    });
  },
);
