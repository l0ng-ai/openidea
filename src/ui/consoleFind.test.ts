import { describe, expect, it } from "vitest";
import { AppendedFind, DEFAULT_FIND_OPTIONS, findInLines, MAX_MATCHES, type FindOptions } from "./consoleFind";

const lines = (...texts: string[]) => texts.map((text, i) => ({ id: i + 1, text }));
const opts = (extra: Partial<FindOptions> = {}): FindOptions => ({ ...DEFAULT_FIND_OPTIONS, ...extra });

describe("findInLines", () => {
  it("finds every occurrence on every line, ignoring case by default", () => {
    expect(findInLines(lines("alpha beta", "gamma Beta", "BETA again"), "beta", opts()).matches).toEqual([
      { line: 0, lineId: 1, start: 6, end: 10 },
      { line: 1, lineId: 2, start: 6, end: 10 },
      { line: 2, lineId: 3, start: 0, end: 4 },
    ]);
  });

  it("matches case only when asked", () => {
    expect(findInLines(lines("beta Beta BETA"), "Beta", opts({ caseSensitive: true })).matches).toEqual([
      { line: 0, lineId: 1, start: 5, end: 9 },
    ]);
  });

  it("keeps whole words only", () => {
    expect(findInLines(lines("cat concatenate cat."), "cat", opts({ wholeWord: true })).matches).toEqual([
      { line: 0, lineId: 1, start: 0, end: 3 },
      { line: 0, lineId: 1, start: 16, end: 19 },
    ]);
  });

  it("does not take a supplementary-plane letter as a word boundary", () => {
    expect(findInLines(lines("cat𠮷 𠮷cat cat"), "cat", opts({ wholeWord: true })).matches).toEqual([
      { line: 0, lineId: 1, start: 12, end: 15 },
    ]);
  });

  it("treats a literal query literally", () => {
    const matches = findInLines(lines("a.b axb a.b"), "a.b", opts()).matches;
    expect(matches.map((m) => m.start)).toEqual([0, 8]);
  });

  it("uses a regular expression when asked", () => {
    expect(findInLines(lines("beta betta b3ta"), "b.ta", opts({ regex: true })).matches).toHaveLength(2);
  });

  it("applies whole words to regular expression matches", () => {
    expect(findInLines(lines("cat concatenate cat"), "c.t", opts({ regex: true, wholeWord: true })).matches).toEqual([
      { line: 0, lineId: 1, start: 0, end: 3 },
      { line: 0, lineId: 1, start: 16, end: 19 },
    ]);
  });

  it("reports an invalid regular expression instead of throwing", () => {
    expect(findInLines(lines("anything"), "(", opts({ regex: true }))).toEqual({
      matches: [],
      overflow: false,
      invalid: true,
    });
  });

  it("skips empty regular expression matches", () => {
    expect(findInLines(lines("abc"), "x*", opts({ regex: true })).matches).toEqual([]);
  });

  it("steps over a surrogate pair after an empty regular expression match", () => {
    expect(findInLines(lines("a😀b"), "x*", opts({ regex: true })).matches).toEqual([]);
    expect(findInLines(lines("cat cat𠮷"), "cat|(?=𠮷)", opts({ regex: true, wholeWord: true })).matches).toEqual([
      { line: 0, lineId: 1, start: 0, end: 3 },
    ]);
  });

  it("caps the matches and reports the overflow", () => {
    const result = findInLines(lines("x x x x"), "x", opts(), 2);
    expect(result.matches).toHaveLength(2);
    expect(result.overflow).toBe(true);
  });

  it("has no overflow when the cap is exact", () => {
    expect(findInLines(lines("x x"), "x", opts(), 2)).toMatchObject({ overflow: false });
    expect(findInLines(lines("x x"), "x", opts(), MAX_MATCHES).matches).toHaveLength(2);
  });

  it("returns nothing for an empty query", () => {
    expect(findInLines(lines("a b"), " ", opts({ regex: false })).matches).toHaveLength(1);
    expect(findInLines(lines("text"), "", opts()).matches).toEqual([]);
  });
});

describe("findInLines backward", () => {
  it("keeps the last matches, in document order", () => {
    const result = findInLines(lines("x1 x2", "x3", "y", "x4 x5"), "x\\d", opts({ regex: true }), 3, true);
    expect(result.matches.map((m) => [m.line, m.start])).toEqual([
      [1, 0],
      [3, 0],
      [3, 3],
    ]);
    expect(result.overflow).toBe(true);
  });

  it("keeps a line's last matches when the cap falls inside it", () => {
    const result = findInLines(lines("x x x", "x"), "x", opts(), 3, true);
    expect(result.matches.map((m) => [m.line, m.start])).toEqual([
      [0, 2],
      [0, 4],
      [1, 0],
    ]);
    expect(result.overflow).toBe(true);
  });

  it("has no overflow when the cap is exact", () => {
    expect(findInLines(lines("x", "x"), "x", opts(), 2, true)).toMatchObject({ overflow: false });
    expect(findInLines(lines("x", "", "x"), "x", opts(), 2, true).matches).toHaveLength(2);
  });
});

describe("AppendedFind", () => {
  const cut = () => false;
  const output = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i, text: `line ${i} a` }));

  it("collects from the anchor line, so a common first letter finds the output in view", () => {
    const rows = output(3_000);
    const result = new AppendedFind(cut).find(rows, "a", opts(), 2_500);
    expect(result.overflow).toBe(true);
    expect(result.matches).toHaveLength(MAX_MATCHES);
    // The 500 lines from the anchor on, then the 1 500 nearest above it.
    expect(result.matches[0]!.line).toBe(1_000);
    expect(result.matches.findIndex((m) => m.line >= 2_500)).toBe(1_500);
    expect(result.matches.at(-1)!.line).toBe(2_999);
  });

  it("collects from the top without an anchor", () => {
    const result = new AppendedFind(cut).find(output(3_000), "a", opts());
    expect(result.matches[0]!.line).toBe(0);
    expect(result.matches.at(-1)!.line).toBe(MAX_MATCHES - 1);
  });

  it("searches again when the anchor moves", () => {
    const find = new AppendedFind(cut);
    const rows = output(3_000);
    const options = opts();
    expect(find.find(rows, "a", options, 0).matches[0]!.line).toBe(0);
    expect(find.find(rows, "a", options, 2_500).matches[0]!.line).toBe(1_000);
  });

  it("resumes over copies of the output that keep its earlier rows", () => {
    const find = new AppendedFind(cut);
    const options = opts();
    let rows = output(10);
    find.find(rows, "a", options, 5);
    // A copy with two more lines and a changed last line, as the Debug console's store makes.
    const changed = { ...rows[9]!, text: "line 9 aa" };
    rows = [...rows.slice(0, 9), changed, { id: 10, text: "a" }, { id: 11, text: "b" }];
    expect(find.find(rows, "a", options, 5)).toEqual(new AppendedFind(cut).find(rows, "a", options, 5));
    // Trimmed from the front: searched again from scratch.
    rows = rows.slice(3);
    expect(find.find(rows, "a", options, 5)).toEqual(new AppendedFind(cut).find(rows, "a", options, 5));
  });

  it("reports an invalid regular expression on a resumed search", () => {
    const find = new AppendedFind(cut);
    const options = opts({ regex: true });
    const rows = output(3);
    expect(find.find(rows, "[", options).invalid).toBe(true);
    expect(find.find([...rows, { id: 3, text: "x" }], "[", options).invalid).toBe(true);
  });
});
