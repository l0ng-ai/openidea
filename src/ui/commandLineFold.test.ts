import { describe, expect, it } from "vitest";
import { CommandLineFoldTracker, commandLineFolds, commandLinePlaceholder } from "./commandLineFold";

type Row = { id: number; text: string; ide: boolean };

let nextId = 0;
const row = (text: string, ide = true): Row => ({ id: ++nextId, text, ide });
const printed = (line: Row) => line.ide;
const cut = (line: { text: string }) => line.text.length >= 8_000 && !line.text.endsWith("\n");
const entries = (folds: Map<number, number>) => [...folds];

describe("command line folding", () => {
  it("shows the program, quoted or not, and ` ...`, as IDEA does", () => {
    expect(commandLinePlaceholder('"C:\\Program Files\\jdk-17\\bin\\java.exe" -cp a.jar App\n')).toBe(
      '"C:\\Program Files\\jdk-17\\bin\\java.exe" ...',
    );
    expect(commandLinePlaceholder("/usr/bin/java -cp a.jar App")).toBe("/usr/bin/java ...");
    expect(commandLinePlaceholder("java")).toBe("java ...");
  });

  it("folds the long lines the IDE printed, whole when they were cut into rows", () => {
    const cp = "x".repeat(1200);
    type L = { text: string; ide: boolean; cut?: boolean };
    const lines: L[] = [
      { text: "Starting debugger…\n", ide: true },
      { text: `java -cp ${cp.slice(0, 600)}`, ide: true, cut: true },
      { text: `${cp.slice(600)} App\n`, ide: true },
      { text: `${cp}\n`, ide: false },
      { text: `java -cp short App\n`, ide: true },
    ];
    expect([
      ...commandLineFolds(
        lines,
        (l) => l.ide,
        (l) => !!l.cut,
      ),
    ]).toEqual([[1, 2]]);
    // A line whose last row may still grow is left until it ends.
    expect(
      commandLineFolds(
        lines.slice(0, 2),
        (l) => l.ide,
        (l) => !!l.cut,
      ).size,
    ).toBe(0);
  });
});

describe("CommandLineFoldTracker", () => {
  it("keeps the same map for the same rows and rescans the tail as output streams in", () => {
    const tracker = new CommandLineFoldTracker<Row>();
    const head = row("Starting debugger…\n");
    const command = row(`${"x".repeat(1200)}\n`);
    const before = tracker.foldsFor([head], printed, cut);
    expect(entries(before)).toEqual([]);
    const rows = [head, command];
    const folds = tracker.foldsFor(rows, printed, cut);
    expect(entries(folds)).toEqual([[1, 1]]);
    // The same rows again (a StrictMode double render) return the same map.
    expect(tracker.foldsFor(rows, printed, cut)).toBe(folds);
    // The map handed out earlier was not mutated by the later call.
    expect(entries(before)).toEqual([]);
    // New predicates recompute even for the same rows.
    expect(entries(tracker.foldsFor(rows, () => false, cut))).toEqual([]);
  });

  it("does not rescan rows before the previous last row's cut chain", () => {
    const tracker = new CommandLineFoldTracker<Row>();
    let calls = 0;
    const countedCut = (line: Row) => {
      calls++;
      return cut(line);
    };
    const head = row("head\n");
    const middle = Array.from({ length: 20 }, (_, i) => row(`line ${i}\n`));
    const rows = [head, ...middle];
    tracker.foldsFor(rows, printed, countedCut);
    calls = 0;
    const next = [...rows, row(`${"x".repeat(1200)}\n`)];
    expect(entries(tracker.foldsFor(next, printed, countedCut))).toEqual([[21, 1]]);
    // Only the end of the previous rows was checked, not the 20 rows before it.
    expect(calls).toBeLessThan(10);
  });

  it("rescans the last row when it is cloned with the same id", () => {
    const tracker = new CommandLineFoldTracker<Row>();
    const head = row("head\n");
    const partial = row("java -cp ");
    expect(entries(tracker.foldsFor([head, partial], printed, cut))).toEqual([]);
    // Streaming output clones the last row (same id) and appends to its text.
    const grown = { ...partial, text: `${partial.text}${"x".repeat(1100)}` };
    const folded = tracker.foldsFor([head, grown], printed, cut);
    expect(entries(folded)).toEqual([[1, 1]]);
    // A carriage return rewrites the same row, shrinking it below the fold length.
    const rewritten = { ...grown, text: "done\n" };
    expect(entries(tracker.foldsFor([head, rewritten], printed, cut))).toEqual([]);
    // The map handed out before the fold went away was not mutated.
    expect(entries(folded)).toEqual([[1, 1]]);
    // And growing it again folds it again.
    const regrown = { ...rewritten, text: `${"y".repeat(1500)}\n` };
    expect(entries(tracker.foldsFor([head, regrown], printed, cut))).toEqual([[1, 1]]);
  });

  it("folds a command line cut into rows once its continuation arrives", () => {
    const tracker = new CommandLineFoldTracker<Row>();
    const head = row("Starting\n");
    const first = row("x".repeat(8_000));
    const second = row("y".repeat(8_000));
    const rest = row(`${"z".repeat(300)}\n`);
    expect(entries(tracker.foldsFor([head, first], printed, cut))).toEqual([]);
    expect(entries(tracker.foldsFor([head, first, second], printed, cut))).toEqual([]);
    expect(entries(tracker.foldsFor([head, first, second, rest], printed, cut))).toEqual([[1, 3]]);
    // Appending after the folded command line leaves its fold alone.
    const rows = [head, first, second, rest, row("after\n")];
    expect(entries(tracker.foldsFor(rows, printed, cut))).toEqual([[1, 3]]);
  });

  it("drops a fold when a row grows to the cut length and restores it when its continuation arrives", () => {
    const tracker = new CommandLineFoldTracker<Row>();
    const head = row("head\n");
    const growing = row("x".repeat(1200));
    expect(entries(tracker.foldsFor([head, growing], printed, cut))).toEqual([[1, 1]]);
    // At exactly the cut length, without a line break, the row continues on a row not yet here.
    const full = { ...growing, text: "x".repeat(8_000) };
    expect(entries(tracker.foldsFor([head, full], printed, cut))).toEqual([]);
    const rest = row(`${"y".repeat(200)}\n`);
    expect(entries(tracker.foldsFor([head, full, rest], printed, cut))).toEqual([[1, 2]]);
  });

  it("recomputes from the front when output is trimmed, exposing a fold at the new start", () => {
    const tracker = new CommandLineFoldTracker<Row>();
    const a = row("a".repeat(8_000));
    const b = row("b".repeat(8_000));
    const c = row(`${"c".repeat(500)}\n`);
    const d = row(`${"d".repeat(1200)}\n`);
    expect(entries(tracker.foldsFor([a, b, c], printed, cut))).toEqual([[0, 3]]);
    // Trimming the first row leaves `b`, a cut row, at the front: it now starts a fold of its own.
    expect(entries(tracker.foldsFor([b, c], printed, cut))).toEqual([[0, 2]]);
    expect(entries(commandLineFolds([b, c], printed, cut))).toEqual([[0, 2]]);
    // A trim that appends in the same update can keep or grow the length: the changed first row
    // still forces a full scan, so the new fold at the front is found.
    expect(entries(tracker.foldsFor([a, b, c, d], printed, cut))).toEqual([
      [0, 3],
      [3, 1],
    ]);
    expect(entries(tracker.foldsFor([b, c, d, row("e\n")], printed, cut))).toEqual([
      [0, 2],
      [2, 1],
    ]);
  });

  it("rescans the whole cut chain when its last row is rewritten", () => {
    const tracker = new CommandLineFoldTracker<Row>();
    const head = row("head\n");
    const first = row("x".repeat(8_000));
    const end = row(`${"y".repeat(500)}\n`);
    expect(entries(tracker.foldsFor([head, first, end], printed, cut))).toEqual([[1, 2]]);
    // The chain's last row (same id) is rewritten into a cut row at the end: the fold goes away.
    const cutEnd = { ...end, text: "y".repeat(8_000) };
    expect(entries(tracker.foldsFor([head, first, cutEnd], printed, cut))).toEqual([]);
    // Its continuation completes the chain again.
    const rest = row("z\n");
    expect(entries(tracker.foldsFor([head, first, cutEnd, rest], printed, cut))).toEqual([[1, 3]]);
  });

  it("falls back to a full scan on clear, reset, prepend and merge", () => {
    const tracker = new CommandLineFoldTracker<Row>();
    const longLine = () => row(`${"x".repeat(1200)}\n`);
    const rows = [row("head\n"), longLine()];
    expect(entries(tracker.foldsFor(rows, printed, cut))).toEqual([[1, 1]]);
    // Clear: a new empty array, then output starting over at index 0.
    expect(entries(tracker.foldsFor([], printed, cut))).toEqual([]);
    expect(entries(tracker.foldsFor([longLine()], printed, cut))).toEqual([[0, 1]]);
    // A reset replaces the rows with another array: folds are found at their new indices.
    const reset = [row("a\n"), longLine(), row("b\n"), longLine()];
    expect(entries(tracker.foldsFor(reset, printed, cut))).toEqual([
      [1, 1],
      [3, 1],
    ]);
    // A prepend/merge moves earlier folds back and can join a chain across the boundary.
    const prepended = [row("p\n"), row("q\n"), ...reset];
    expect(entries(tracker.foldsFor(prepended, printed, cut))).toEqual([
      [3, 1],
      [5, 1],
    ]);
    const merged = [row("p".repeat(8_000)), ...prepended];
    expect(entries(tracker.foldsFor(merged, printed, cut))).toEqual([
      [0, 2],
      [4, 1],
      [6, 1],
    ]);
    // Merging an empty console in front leaves the rows the same.
    expect(entries(tracker.foldsFor([...[], ...merged], printed, cut))).toEqual([
      [0, 2],
      [4, 1],
      [6, 1],
    ]);
  });

  it("still matches commandLineFolds for rows without ids", () => {
    const tracker = new CommandLineFoldTracker<{ text: string }>();
    const all = () => true;
    const head = { text: "head\n" };
    const partial = { text: "x".repeat(1200) };
    expect(entries(tracker.foldsFor([head, partial], all, cut))).toEqual([[1, 1]]);
    const rewritten = { ...partial, text: "done\n" };
    expect(entries(tracker.foldsFor([head, rewritten], all, cut))).toEqual([]);
  });

  it("matches commandLineFolds over randomized streaming, rewrite, trim, clear and merge sequences", () => {
    let seed = 0x9e3779b9;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = (values: readonly string[]) => values[Math.floor(random() * values.length)]!;
    const texts = ["short\n", "a".repeat(600), "b".repeat(1200), "c".repeat(8_000), `${"d".repeat(500)}\n`];
    const suffixes = ["", "e".repeat(200), "f".repeat(900), "g".repeat(8_000), "\n"];
    const rewrites = ["", "ok\r\n", "progress 10%", "h".repeat(1200), "i".repeat(8_000)];
    let id = 0;
    const newRow = (text?: string): Row => ({ id: ++id, text: text ?? pick(texts), ide: random() < 0.6 });
    let rows: Row[] = [];
    const tracker = new CommandLineFoldTracker<Row>();
    let previous = new Map<number, number>();
    for (let step = 0; step < 500; step++) {
      const op = Math.floor(random() * 8);
      if (rows.length === 0 || op === 0) {
        rows = [...rows, newRow()];
      } else if (op === 1) {
        // A partial last row grows: the store clones it, keeping its id, and may append more rows.
        const last = rows.at(-1)!;
        const grown = { ...last, text: last.text + pick(suffixes) };
        rows = [...rows.slice(0, -1), grown, ...(random() < 0.5 ? [newRow()] : [])];
      } else if (op === 2) {
        // A carriage return rewrites the last row in place (same id).
        const last = rows.at(-1)!;
        rows = [...rows.slice(0, -1), { ...last, text: pick(rewrites) }];
      } else if (op === 3) {
        rows = rows.slice(Math.min(rows.length, Math.floor(random() * 3)));
      } else if (op === 4) {
        rows = [];
      } else if (op === 5) {
        rows = [...rows];
      } else if (op === 6) {
        const before = Array.from({ length: Math.floor(random() * 3) }, () => newRow());
        rows = [...before, ...rows];
      } else {
        rows = Array.from({ length: Math.floor(random() * 4) }, () => newRow());
      }
      if (rows.length > 80) rows = rows.slice(rows.length - 80);
      const snapshot = [...previous];
      const folds = tracker.foldsFor(rows, printed, cut);
      expect([...folds]).toEqual([...commandLineFolds(rows, printed, cut)]);
      expect([...previous]).toEqual(snapshot);
      previous = folds;
    }
  });
});
